// Task engine. Runs one task end to end in a disposable worktree and
// decides by measurement, never by what a worker says:
//
//   worktree at the verified base → baseline run of every gate
//   → [feature, medium+] acceptance tests from another family: visible ones are written into the
//     tree and must newly fail; hidden ones (required) are stored outside the repository
//   → [debug] reproduction test + root cause from another family; the test must newly fail
//   → test lock (acceptance tests, every existing test, runner config)
//   → produce → checks: lock, bypass scan, dependencies, every gate against the baseline, acceptance
//     cases still executed, risk re-classified from the diff, claim check → fix rounds with the
//     failure excerpt only
//   → hidden tests at the produced commit; they must add executed tests and pass (one extra round)
//   → [debug] revert proof
//   → producer-blind review of the full change from the original base → serious findings need a
//     failing test to count as proven → one fix round → verified on the fix state, hidden tests rerun
//   → final verification of every gate in a clean checkout of the exact commit, clean task tree
//   → every rule of the plan the task names must have a passing test that carries its number
//   → local branch proofmill/task-N and a report. Nothing is pushed or merged.
//
// After each stage the task's state is saved (checkpoint.ts): a run that was cut off, or stopped by a
// limit, goes on from the last finished stage with `resumeTask`.
//
// Every model call goes through a Dispatcher (policy roles, budget, Claude guard). Anything not
// verified ends as "dogrulanmadi" or, when only the owner can decide, "beklemede"; never "tamamlandi".
//
// Known limits (DESIGN step 4): agents and gates run with the user's file access, so hidden tests
// are out of sight but not out of reach, and a repository's own test command could print a fake
// summary. Both need the gate sandbox (§16a).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MODE_BUDGET, TASK_BUDGET, VERIFY_RESERVE } from '../router/budget.ts';
import { baselineOf } from '../gates/baseline.ts';
import { loadGates, runGate } from '../gates/gates.ts';
import { findingsOf, type FindingRow } from '../review/findings.ts';
import { redactSecrets } from '../security/redact.ts';
import type { Risk, Store, TaskStatus } from '../store/db.ts';
import { ensureNoPushHooks, linkNodeModules, openTaskWorktree, removeWorktree, resolveCommit, worktreesDir } from '../worktree/worktree.ts';
import { finalVerify } from './stages/final.ts';
import { hiddenStage } from './stages/hidden.ts';
import { produce } from './stages/produce.ts';
import { reviewStage } from './stages/review.ts';
import { readSettings, settingsPath } from '../setup/settings.ts';
import { testsFirst } from './stages/tests-first.ts';
import { beat, checkpointOf, claimCheckpoint, dropCheckpoint, openCheckpoint, saveCheckpoint, STAGES, type Stage, type TaskCheckpoint } from './checkpoint.ts';
import { decisionsCut, decisionsSection, pickRules, withRules } from './rules.ts';
import { leftoverRules } from './leftover.ts';
import { loadHidden } from '../tests/hidden.ts';
import { makeGit, publishBranch, TaskRun, type Checked } from './task-run.ts';
import { TaskError, type Mode, type TaskOptions, type TaskReport } from './task-types.ts';
import { shown } from '../words.ts';

export { riskOfChange, TaskError, type Mode, type StepLog, type TaskOptions, type TaskReport } from './task-types.ts';

/** Refuses the projects the owner blocked. No readable settings: every project is refused (fail closed). */
export function assertAllowedProject(repo: string): void {
  const blocked = readSettings().blockedProjects;
  const remote = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, encoding: 'utf8', windowsHide: true }).stdout ?? '';
  const hay = `${path.resolve(repo)}\n${remote}`.toLowerCase();
  const hit = blocked.find((p) => hay.includes(p.toLowerCase()));
  if (hit) throw new TaskError(`"${hit}" is on the owner's list of projects the factory must not touch (${settingsPath()})`);
}

export async function runTask(o: TaskOptions): Promise<TaskReport> {
  assertAllowedProject(o.repo);
  const risk: Risk = o.risk ?? (o.mode === 'quick' ? 'low' : 'medium');
  const { store } = o;
  const taskBudget = o.mode === 'quick' ? MODE_BUDGET.quickFix : TASK_BUDGET[risk];
  const runId = store.createRun({ mode: o.mode, title: o.request.slice(0, 80), budgetCalls: o.mode === 'feature' ? MODE_BUDGET.feature : taskBudget });
  const taskId = store.createTask({ runId, title: o.request.slice(0, 80), risk, budgetCalls: taskBudget, verifyReserve: VERIFY_RESERVE[risk] });
  const { mode, request, size, ui, alongside, earlier, rules, by } = o;
  const cp: TaskCheckpoint = { stage: 'start', base: resolveCommit(o.repo, o.base), tree: `task-${taskId}`, options: { mode, request, risk, size, ui, alongside, earlier, rules, by } };
  openCheckpoint(store, 'task', taskId, cp);
  store.setTaskStatus(taskId, 'running');
  o.onTask?.(taskId);
  return work(new TaskRun(o, { taskId, runId }, risk), cp);
}

/** Goes on with a task that was cut off or stopped by a limit, after its last finished stage. */
export async function resumeTask(o: Pick<TaskOptions, 'repo' | 'dispatcher' | 'store' | 'gates' | 'fetch' | 'keepWorktree' | 'onDone'> & { taskId: number }): Promise<TaskReport> {
  assertAllowedProject(o.repo);
  const { store, taskId } = o;
  const cp = claimCheckpoint(store, 'task', taskId);
  const row = store.task(taskId);
  const t = new TaskRun({ ...cp.options, base: cp.base, repo: o.repo, dispatcher: o.dispatcher, store, gates: o.gates, fetch: o.fetch, keepWorktree: o.keepWorktree, onDone: o.onDone }, { taskId, runId: row.run_id }, cp.options.risk ?? row.risk);
  t.risk = row.risk; // what the change raised it to
  const git = makeGit(ensureNoPushHooks(o.repo));
  const left = path.join(worktreesDir(o.repo), cp.tree);
  let note = '';
  if (existsSync(left)) {
    let safe = true;
    if (!cp.bare) try {
      const lock = fullPath(left, git(left, ['rev-parse', '--git-path', 'index.lock']).out.trim());
      rmSync(lock, { force: true }); // its process is gone
      git(left, ['add', '-A']);
      const tree = git(left, ['write-tree']).out.trim();
      cp.partial = git(left, ['commit-tree', tree, '-p', 'HEAD', '-m', `proofmill: task ${taskId} unfinished work`]).out.trim();
    } catch (e) {
      safe = false;
      note = `; its unfinished files could not be taken over and stay in ${left} (${(e as Error).message.split('\n')[0]})`;
    }
    // Kept in a commit from here on, whatever happens to the folder.
    if (cp.partial) git(o.repo, ['update-ref', `refs/proofmill/task-${taskId}-left`, cp.partial]);
    if (safe) {
      cp.bare = true;
      saveCheckpoint(store, 'task', taskId, cp); // before the folder goes: a cut here must not lose the way to the files
      try {
        removeWorktree({ dir: left, base: cp.base, repo: o.repo });
      } catch {
        note += '; the old work folder is still in use and stays';
      }
    }
  }
  cp.tree = `task-${taskId}-${Date.now().toString(36)}`;
  const why = cp.paused ?? 'the run was cut off';
  cp.paused = undefined;
  cp.bare = true;
  saveCheckpoint(store, 'task', taskId, cp);
  store.setTaskStatus(taskId, 'running');
  return work(t, cp, `goes on after "${cp.stage}" (${why})${note}`);
}

const fullPath = (dir: string, p: string) => (path.isAbsolute(p) ? p : path.join(dir, p));
const hashOf = (files: Record<string, string>) => createHash('sha256').update(JSON.stringify(Object.entries(files).sort())).digest('hex');

/** The state after a finished stage, put back into a fresh copy that stands at the task's base. */
function restore(t: TaskRun, cp: TaskCheckpoint): void {
  const s = cp.state!;
  Object.assign(t, { head: s.head, testsCommit: s.testsCommit, acceptance: s.acceptance, minExecuted: s.minExecuted, rootCause: s.rootCause, reproNames: s.reproNames, lock: s.lock, testFamily: s.testFamily, signals: s.signals, proven: s.proven });
  t.proofPassed = new Set(s.proofPassed);
  t.refuted = new Map(s.refuted);
  t.git(t.dir, ['reset', '--hard', '-q', s.head]);
  t.hidden = loadHidden(t.o.repo, t.taskId);
  if (hashOf(t.hidden) !== s.hiddenHash) throw new TaskError('the hidden tests of this task are gone or changed; it cannot go on, start it again');
  t.testSources = [...t.acceptance.map((f) => t.readTest(f)), ...Object.values(t.hidden)];
  if (t.testFamily === t.producer.family && !s.report.oneFamily) throw new TaskError(`the tests were written by ${t.testFamily}, which may not write the code too; go on with another writer (--by)`);
  // Files a worker left half done. After the other stages what lies there is not the producer's.
  if (cp.partial && (cp.stage === 'tests' || cp.stage === 'proven')) t.git(t.dir, ['read-tree', '--reset', '-u', cp.partial]);
}

async function work(t: TaskRun, cp: TaskCheckpoint, resumed?: string): Promise<TaskReport> {
  const { o, store, taskId } = t;
  const { request } = o;
  if (cp.state) t.report = { ...t.report, ...structuredClone(cp.state.report) };
  if (resumed) t.log('resume', true, resumed);
  const still = beat(store, 'task', taskId);
  t.save = (stage: Stage) => {
    cp.stage = stage;
    cp.partial = undefined;
    cp.state = {
      head: t.head, testsCommit: t.testsCommit, acceptance: t.acceptance, minExecuted: t.minExecuted, rootCause: t.rootCause, reproNames: t.reproNames, lock: t.lock,
      hiddenHash: hashOf(t.hidden), testFamily: t.testFamily, signals: t.signals, proofPassed: [...t.proofPassed], refuted: [...t.refuted], proven: t.proven,
      report: { steps: t.report.steps, asks: t.report.asks, oneFamily: t.report.oneFamily, decisions: t.report.decisions },
    };
    if (!saveCheckpoint(store, 'task', taskId, cp)) throw new TaskError('this task was closed or taken over by another run');
    t.git(o.repo, ['update-ref', `refs/proofmill/task-${taskId}`, t.head]); // git must not clean the commit away
  };
  let hasWorktree = false;
  let opened = false; // worktree and git both ready

  const finish = async (status: TaskStatus): Promise<TaskReport> => {
    t.cleanup();
    if (opened) {
      try {
        const dirty = t.git(t.wt.dir, ['status', '--porcelain', '--untracked-files=all']).out.trim();
        if (status === 'tamamlandi' && dirty) {
          // Something changed the tree after the last check: those edits were never verified.
          t.log('final', false, 'the task tree changed after the last check; the unverified edits are not delivered');
          status = 'dogrulanmadi';
        } else if (status !== 'tamamlandi' && dirty) {
          t.head = t.commit(`proofmill: task ${taskId} partial (${status})`); // kept for inspection only
        }
        if (t.head && t.head !== t.wt.base) {
          let branch = `proofmill/task-${taskId}`;
          const tip = t.git(o.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], [0, 1]).out.trim();
          if ((resumed && tip && tip !== cp.tip) || !publishBranch(t.git, o.repo, branch, t.head, tip)) {
            branch += `-${Date.now().toString(36)}`; // the owner worked on it meanwhile
            if (!publishBranch(t.git, o.repo, branch, t.head, '')) throw new TaskError(`${branch} could not be written`);
          }
          t.report.branch = branch;
          t.report.commit = t.head;
        }
      } catch (e) {
        t.log('branch', false, (e as Error).message);
        if (status === 'tamamlandi') {
          status = 'beklemede';
          t.ask(`the verified commit ${t.head} could not be put on a branch; recover it by sha`);
        }
      }
    }
    t.report.status = status;
    t.report.risk = t.risk;
    // An abandoned task (proofmill tasks --abandon) keeps its status; this worker does not overwrite it.
    if (!store.finishTask(taskId, status)) t.log('status', false, `task was abandoned while running; result ${status} not recorded`);
    else if (status === 'tamamlandi' && t.report.commit) store.markVerified('task', taskId, t.report.commit, cp.base, t.risk);
    if (status === 'tamamlandi') o.onDone?.(t.report); // whoever ordered it notes the commit before the record goes
    keepOrClose(status);
    t.report.findings = findingsOf(store, taskId).map((f: FindingRow) => ({ id: f.id, severity: f.severity, status: f.status, claim: f.claim }));
    t.report.spend = store.spendOf(taskId);
    t.report.reportFile = writeReport(o.repo, t.report, o.request);
    return t.report;
  };

  /** A task stopped by a limit keeps its record for `continue`; a finished one needs it no more. */
  const keepOrClose = (status: TaskStatus): void => {
    try {
      if (resumed && cp.bare) {
        // It never got back to where it was (no account, another writer needed): nothing is lost, try again later.
        cp.tip = t.report.commit ?? cp.tip;
        cp.paused = t.report.steps.at(-1)?.note.split('\n')[0] ?? 'could not go on';
        if (saveCheckpoint(store, 'task', taskId, cp, { release: true })) t.report.paused = cp.paused;
        return;
      }
      if (t.cutBy && (status === 'basarisiz' || status === 'dogrulanmadi') && store.task(taskId).status === status) {
        cp.paused = t.cutBy;
        cp.tip = t.report.commit ?? cp.tip;
        if (t.report.commit && t.report.commit !== cp.state?.head) cp.partial = t.report.commit;
        if (saveCheckpoint(store, 'task', taskId, cp, { release: true })) t.report.paused = t.cutBy;
        return;
      }
      if (dropCheckpoint(store, 'task', taskId, { own: true }) && opened) for (const ref of ['', '-left']) t.git(o.repo, ['update-ref', '-d', `refs/proofmill/task-${taskId}${ref}`]);
    } catch (e) {
      t.log('checkpoint', false, (e as Error).message);
    }
  };

  try {
    t.wt = openTaskWorktree(o.repo, { name: cp.tree, base: cp.base });
    hasWorktree = true;
    t.head = t.wt.base;
    t.git = makeGit(ensureNoPushHooks(o.repo));
    opened = true;
    t.dir = t.wt.dir;
    linkNodeModules(t.wt);
    t.rules = pickRules(t.dir, o.rules ?? [], () => leftoverRules(store));
    t.o = { ...o, request: withRules(request, t.rules) };
    t.decisions = decisionsSection(t.dir);
    const cut = decisionsCut(t.dir);
    if (cut) t.log('decisions', false, `the decisions file is too long: its last ${cut} characters reach no worker`);
    t.gates = o.gates ?? loadGates(t.dir);
    const testGate = t.gates.find((g) => g.kind === 'test');
    if (!testGate) throw new TaskError('no test gate found (proofmill.gates.json or a package.json test script)');
    t.testGate = testGate;
    t.runner = `${testGate.cmd} ${(testGate.args ?? []).join(' ')}`.trim();

    // ── Baseline ──
    for (const g of t.gates) {
      let r = runGate(t.dir, g, { store, taskId });
      if (r.fault) r = runGate(t.dir, g, { store, taskId });
      // Tests or a robot that could not even start measure nothing: said before anything is paid for.
      if (r.fault && ((g.kind === 'test' && !r.tests) || (g.kind === 'play' && /the robot could not play/.test(r.output ?? '')))) throw t.computer(g, r.fault);
      t.baseRuns.set(g.name, r);
    }
    t.baseline = baselineOf(t.baseRuns.get(testGate.name)!);
    t.log('baseline', true, `test: ${t.baseline.ok ? 'green' : `red (${t.baseline.failedNames?.length ?? "?"} failing before the task)`}`);
    const oldRed = t.gates.filter((g) => g !== testGate && !t.baseRuns.get(g.name)?.ok).map((g) => g.name);
    if (oldRed.length) t.log('baseline', false, `already red before the task: ${oldRed.join(', ')}; any different failure there blocks the task`);
    t.producer = await t.healthyProducer(cp.state?.report.oneFamily ? undefined : cp.state?.testFamily);
    if (cp.state) restore(t, cp);
    cp.bare = undefined;
    if (resumed && !saveCheckpoint(store, 'task', taskId, cp)) throw new TaskError('this task was closed or taken over by another run');

    // ── Stages: each returns a final status to stop, or goes on ──
    // Read once: a stage below saves its own mark, and that must not skip the ones after it.
    const from = STAGES.indexOf(cp.stage);
    const has = (s: Stage) => from >= STAGES.indexOf(s);
    let stop;
    if (!has('tests')) {
      stop = await testsFirst(t);
      if (stop) return await finish(stop);
      t.save('tests');
    }
    if (!has('reviewed')) {
      let produced: Checked | undefined;
      if (!has('produced')) {
        const p = await produce(t);
        if ('stop' in p) return await finish(p.stop ?? 'dogrulanmadi');
        produced = p.produced;
        t.save('produced');
      } else if (!has('proven')) {
        // Nothing is taken from the record: the checks run again on the commit it names.
        produced = await t.check(t.testsCommit);
        if (produced.tampered.length) return await finish(t.onTamper('resume', produced) ?? 'beklemede');
        t.ask(...produced.asks);
        if (!produced.ok) {
          t.log('resume', false, `the saved work no longer passes: ${produced.failures[0].split('\n')[0]}`);
          return await finish('dogrulanmadi');
        }
        forgetCutReview(t);
      }
      if (produced) {
        const h = await hiddenStage(t, produced);
        if ('stop' in h) return await finish(h.stop ?? 'dogrulanmadi');
        produced = h.produced;
        t.save('produced');
      }
      stop = await reviewStage(t, produced);
      if (stop) return await finish(stop);
      t.save('reviewed');
    }
    stop = await finalVerify(t);
    if (stop) return await finish(stop);
    return await finish(t.report.asks.length ? 'beklemede' : 'tamamlandi');
  } catch (err) {
    t.log('engine', false, (err as Error).message);
    return await finish('basarisiz');
  } finally {
    still();
    if (hasWorktree && !o.keepWorktree) removeWorktree(t.wt);
  }
}

/**
 * A review cut in the middle runs again from the start, so its open findings would count twice. One
 * that a test had already proven stays and blocks: the new review may not come across it.
 */
function forgetCutReview(t: TaskRun): void {
  t.store.db.prepare("DELETE FROM findings WHERE task_id = ? AND status = 'tespit'").run(t.taskId);
  for (const f of findingsOf(t.store, t.taskId).filter((x) => x.status === 'kanitlandi')) t.ask(`before the run was cut off a test proved finding #${f.id} (${f.file ?? '?'}:${f.line ?? '?'}): ${f.claim}; it was not fixed`);
}

/** The report of a task somebody closed by hand: without it nobody can tell later why it never ended. */
export function reportClosed(repo: string, store: Store, taskId: number, why: string): string {
  const row = store.task(taskId);
  const run = store.db.prepare('SELECT mode FROM runs WHERE id = ?').get(row.run_id) as { mode: Mode };
  const cp = checkpointOf(store, 'task', taskId)?.data as TaskCheckpoint | undefined;
  const file = path.join(repo, '.proofmill', 'reports', `task-${taskId}.md`);
  const note = `closed by hand after "${cp?.stage ?? 'start'}": ${why || 'no reason given (tasks --abandon N --why "...")'}`;
  if (existsSync(file)) {
    writeFileSync(file, `${readFileSync(file, 'utf8').trimEnd()}\n\n## Closed\n- ${redactSecrets(note).text}\n`);
    return file;
  }
  return writeReport(repo, {
    taskId, runId: row.run_id, mode: run.mode, risk: row.risk, status: row.status, asks: [],
    steps: [...(cp?.state?.report.steps ?? []), { step: 'closed', ok: false, note }],
    findings: findingsOf(store, taskId).map((f: FindingRow) => ({ id: f.id, severity: f.severity, status: f.status, claim: f.claim })),
    spend: store.spendOf(taskId),
  }, cp?.options.request ?? (store.db.prepare('SELECT title FROM tasks WHERE id = ?').get(taskId) as { title: string }).title);
}

const k = (n: number) => `${(n / 1000).toFixed(1)}k`;

function writeReport(repo: string, r: TaskReport, request: string): string {
  const dir = path.join(repo, '.proofmill', 'reports');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `task-${r.taskId}.md`);
  const lines = [
    `# Task ${r.taskId} — ${shown(r.status)}`,
    '',
    `Mode: ${r.mode} · risk: ${r.risk}${r.branch ? ` · branch: \`${r.branch}\` (${r.commit?.slice(0, 8)})` : ''}`,
    '',
    '## Request',
    request,
    '',
    '## Steps',
    ...r.steps.map((s) => `- ${s.ok ? '✓' : '✗'} ${s.step}: ${s.note.split('\n')[0]}`),
  ];
  if (r.oneFamily) lines.push('', 'Note: one membership was used. The writer and the reviewer were separate sessions of the same family; that is a weaker check than two different families.');
  if (r.replan) lines.push('', '## Back to the plan', `${r.replan.cause === 'test' ? 'A locked test is wrong' : 'The specification is wrong or unclear'} (${r.replan.owner ? 'the user decides' : 'whoever wrote the plan corrects it'}). ${r.replan.where}: ${r.replan.problem}`, `Suggestion: ${r.replan.suggestion}`);
  if (r.paused) lines.push('', '## Stopped halfway', `Stopped by a limit or a wait: ${r.paused}`, `Go on: continue --repo "${repo}" --task ${r.taskId}`);
  if (r.decisions?.length) lines.push('', '## Decisions the writer made (add them to docs/proofmill/decisions.md if they fit)', ...r.decisions.map((d) => `- ${d}`));
  if (r.asks.length) lines.push('', '## Your decision', ...r.asks.map((a) => `- ${a}`));
  if (r.findings.length) lines.push('', '## Findings', ...r.findings.map((f) => `- #${f.id} [${f.severity}] ${shown(f.status)}: ${f.claim}`));
  if (r.spend?.length) {
    const sum = (f: 'input' | 'cached' | 'output') => r.spend!.reduce((n, s) => n + s[f], 0);
    lines.push('', '## Spent', `Total: ${k(sum('input') - sum('cached'))} new input, ${k(sum('cached'))} from cache, ${k(sum('output'))} output`,
      ...r.spend.map((s) => `- ${s.step} (${s.agent}): ${k(s.input - s.cached)} new · ${k(s.cached)} cached · ${k(s.output)} output${s.estimated ? ' (estimate)' : ''}`));
  }
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}
