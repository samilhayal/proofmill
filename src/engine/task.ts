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
//   → local branch proofmill/task-N and a report. Nothing is pushed or merged.
//
// Every model call goes through a Dispatcher (policy roles, budget, Claude guard). Anything not
// verified ends as "dogrulanmadi" or, when only the owner can decide, "beklemede"; never "tamamlandi".
//
// Known limits (DESIGN step 4): agents and gates run with the user's file access, so hidden tests
// are out of sight but not out of reach, and a repository's own test command could print a fake
// summary. Both need the gate sandbox (§16a).

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MODE_BUDGET, TASK_BUDGET, VERIFY_RESERVE } from '../budget/budget.ts';
import { baselineOf } from '../gates/baseline.ts';
import { loadGates, runGate } from '../gates/gates.ts';
import { findingsOf, type FindingRow } from '../review/findings.ts';
import type { Risk, TaskStatus } from '../store/db.ts';
import { ensureNoPushHooks, linkNodeModules, openTaskWorktree, removeWorktree } from '../worktree/worktree.ts';
import { finalVerify } from './stages/final.ts';
import { hiddenStage } from './stages/hidden.ts';
import { produce } from './stages/produce.ts';
import { reviewStage } from './stages/review.ts';
import { readSettings, settingsPath } from '../setup/settings.ts';
import { testsFirst } from './stages/tests-first.ts';
import { makeGit, TaskRun } from './task-run.ts';
import { TaskError, type TaskOptions, type TaskReport } from './task-types.ts';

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
  const t = new TaskRun(o, { taskId, runId }, risk);
  store.setTaskStatus(taskId, 'running');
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
          const branch = `proofmill/task-${taskId}`;
          t.git(t.wt.dir, ['branch', '-f', branch, t.head]);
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
    t.report.findings = findingsOf(store, taskId).map((f: FindingRow) => ({ id: f.id, severity: f.severity, status: f.status, claim: f.claim }));
    t.report.spend = store.spendOf(taskId);
    t.report.reportFile = writeReport(o.repo, t.report, o.request);
    return t.report;
  };

  try {
    t.wt = openTaskWorktree(o.repo, { name: `task-${taskId}`, base: o.base });
    hasWorktree = true;
    t.head = t.wt.base;
    t.git = makeGit(ensureNoPushHooks(o.repo));
    opened = true;
    t.dir = t.wt.dir;
    linkNodeModules(t.wt);
    t.gates = o.gates ?? loadGates(t.dir);
    const testGate = t.gates.find((g) => g.kind === 'test');
    if (!testGate) throw new TaskError('no test gate found (proofmill.gates.json or a package.json test script)');
    t.testGate = testGate;
    t.runner = `${testGate.cmd} ${(testGate.args ?? []).join(' ')}`.trim();

    // ── Baseline ──
    for (const g of t.gates) t.baseRuns.set(g.name, runGate(t.dir, g, { store, taskId }));
    t.baseline = baselineOf(t.baseRuns.get(testGate.name)!);
    t.log('baseline', true, `test: ${t.baseline.ok ? 'green' : `red (${t.baseline.failedNames?.length ?? "?"} failing before the task)`}`);
    const oldRed = t.gates.filter((g) => g !== testGate && !t.baseRuns.get(g.name)?.ok).map((g) => g.name);
    if (oldRed.length) t.log('baseline', false, `already red before the task: ${oldRed.join(', ')}; any different failure there blocks the task`);
    t.producer = await t.healthyProducer();

    // ── Stages: each returns a final status to stop, or goes on ──
    let stop = await testsFirst(t);
    if (stop) return await finish(stop);
    const p = await produce(t);
    if ('stop' in p) return await finish(p.stop ?? 'dogrulanmadi');
    const h = await hiddenStage(t, p.produced);
    if ('stop' in h) return await finish(h.stop ?? 'dogrulanmadi');
    stop = await reviewStage(t, h.produced);
    if (stop) return await finish(stop);
    stop = await finalVerify(t);
    if (stop) return await finish(stop);
    return await finish(t.report.asks.length ? 'beklemede' : 'tamamlandi');
  } catch (err) {
    t.log('engine', false, (err as Error).message);
    return await finish('basarisiz');
  } finally {
    if (hasWorktree && !o.keepWorktree) removeWorktree(t.wt);
  }
}

const k = (n: number) => `${(n / 1000).toFixed(1)}k`;

function writeReport(repo: string, r: TaskReport, request: string): string {
  const dir = path.join(repo, '.proofmill', 'reports');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `task-${r.taskId}.md`);
  const lines = [
    `# Görev ${r.taskId} — ${r.status}`,
    '',
    `Mod: ${r.mode} · risk: ${r.risk}${r.branch ? ` · dal: \`${r.branch}\` (${r.commit?.slice(0, 8)})` : ''}`,
    '',
    '## Talep',
    request,
    '',
    '## Adımlar',
    ...r.steps.map((s) => `- ${s.ok ? '✓' : '✗'} ${s.step}: ${s.note.split('\n')[0]}`),
  ];
  if (r.oneFamily) lines.push('', 'Not: tek üyelik kullanıldı. Kodu yazan ve denetleyen aynı ailenin ayrı oturumları; iki farklı ailenin baktığı bir işten daha zayıf bir denetimdir.');
  if (r.asks.length) lines.push('', '## Senin kararın', ...r.asks.map((a) => `- ${a}`));
  if (r.findings.length) lines.push('', '## Bulgular', ...r.findings.map((f) => `- #${f.id} [${f.severity}] ${f.status}: ${f.claim}`));
  if (r.spend?.length) {
    const sum = (f: 'input' | 'cached' | 'output') => r.spend!.reduce((n, s) => n + s[f], 0);
    lines.push('', '## Harcama', `Toplam: ${k(sum('input') - sum('cached'))} yeni giriş, ${k(sum('cached'))} önbellekten, ${k(sum('output'))} çıkış`,
      ...r.spend.map((s) => `- ${s.step} (${s.agent}): ${k(s.input - s.cached)} yeni · ${k(s.cached)} önbellek · ${k(s.output)} çıkış${s.estimated ? ' (tahmin)' : ''}`));
  }
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}
