#!/usr/bin/env node
// proofmill CLI. What setup saved is the permission to call models; --dry only shows who would be asked.

import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { defaultAgents } from './agents/registry.ts';
import { readAgyUsage } from './router/agy-usage.ts';
import { loadRegistry, readCached, SKILL_CACHE, syncSkills } from './skills/registry.ts';
import { runReview } from './engine/review.ts';
import { PolicyError } from './router/policy.ts';
import { detect } from './setup/detect.ts';
import { hasSettings, projectFile, readSettings, settingsFor, SETUP, SettingsError, writerFor } from './setup/settings.ts';
import { foundLines, projectModels, runSetup } from './setup/setup.ts';
import { buildRepoMap } from './context/repomap.ts';
import { studyStep } from './engine/study.ts';
import { BRANCHES, openBranches, QUESTIONS_FILE } from './engine/questions.ts';
import { detector, installDetector } from './play/tells.ts';
import { ideaStep, lookStep, makeStep, planCheckStep, type MakeItem, researchStep, type ResearchKind, type StepContext, type StepResult } from './engine/steps.ts';
import { paper } from './papers.ts';
import { play, PLAY_DIR, PLAY_FILE } from './play/play.ts';
import { ownDispatcher, secondEye } from './engine/dispatch.ts';
import { deskDispatcher, handBack } from './engine/desk.ts';
import { checkpointOf, checkpoints, dropCheckpoint } from './engine/checkpoint.ts';
import { smallCheck } from './engine/small.ts';
import { deliver, deliveryOf, mainBranch } from './engine/deliver.ts';
import { isPrivate, NO_ORIGIN, openRepo, originTrouble, sendBranch, unsent } from './engine/github.ts';
import { decisionsSection, passedNames, planRules, RULE_ID, rulesIn, rulesWithoutTest } from './engine/rules.ts';
import { TEST_FILE } from './review/scans.ts';
import { CHOSEN, CHOSEN_HINT } from './engine/design.ts';
import { headOf, noteLook, readyCheck, readyNow, readyText, type ReadyLine } from './engine/ready.ts';
import { leftoverLine, leftoverParts, leftovers, leftoverStep, leftoverText, OWNER, sortFinding, standing } from './engine/leftover.ts';
import { readSummary, runNight, type Whole } from './engine/night.ts';
import { liftsOf, readCard, scoreStep, type ScoreCard } from './engine/score.ts';
import { adopt } from './engine/adopt.ts';
import { approve, JOB_NAMES, jobNeeded, NeedsError, needsLines, needsStep, readDraft, readNeeds, saveDraft } from './engine/needs.ts';
import { nightPid, openPanel } from './panel/panel.ts';
import { hasPassword, tailscale } from './panel/phone.ts';
import { note, projects } from './panel/projects.ts';
import { ensureNoPushHooks, linkNodeModules, openTaskWorktree, removeWorktree, resolveCommit } from './worktree/worktree.ts';
import { commandWords, shown } from './words.ts';
import { GENRES, today, trendPack } from './trend/trend.ts';
import { makeGit } from './engine/task-run.ts';
import { chainWarnings, readParts, resumeTeam, runTeam, type TeamReport } from './engine/team.ts';
import { assertAllowedProject, reportClosed, resumeTask, runTask, TaskError, type Mode, type TaskReport } from './engine/task.ts';
import { Store, type Risk } from './store/db.ts';
import { CALL_TIMEOUT_MS, localMidnightUtc, MODE_BUDGET, TASK_BUDGET, TASK_TOKEN_CAP } from './router/budget.ts';
import { openLedger, readCodexLimits, usedNow } from './store/ledger.ts';
import { loadGates, runGate, type GateResult } from './gates/gates.ts';

/**
 * proofmill status: how full each account is (real codex limit readings plus factory usage from the
 * shared ledger), today's use against its daily cap, and calls still running anywhere on this machine.
 */
function cmdStatus(): void {
  const ledger = openLedger();
  const now = new Date();
  const since = (h: number) => new Date(now.getTime() - h * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
  const { accounts, caps } = readSettings();
  const fmtReset = (sec: number) => new Date(sec * 1000).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  for (const a of defaultAgents(accounts)) {
    const today = ledger.agentUsageSince(a.id, localMidnightUtc(now));
    const cap = caps[a.id];
    const u5 = ledger.agentUsageSince(a.id, since(5));
    const u7 = ledger.agentUsageSince(a.id, since(24 * 7));
    const home = a.fixedEnv.CODEX_HOME;
    // The others are known from their last answer.
    const l = home ? readCodexLimits(a.id, home) : a.id === 'agy' ? undefined : ledger.limits(a.id);
    const p5 = usedNow(l?.primary, now);
    const p7 = usedNow(l?.secondary, now);
    const limit = l
      ? `limit 5h ${p5}%${p5 && l.primary ? ` (resets ${fmtReset(l.primary.resetsAt)})` : ''} · week ${p7}%${p7 && l.secondary ? ` (resets ${fmtReset(l.secondary.resetsAt)})` : ''} · read ${new Date(l.at).toLocaleString('en-GB')}`
      : home ? 'no limit reading' : '';
    console.log(`${a.id.padEnd(13)} proofmill: 5h ${u5.calls} calls/${Math.round(u5.tokens / 1000)}k · 7d ${u7.calls}/${Math.round(u7.tokens / 1000)}k${cap ? ` · today ${today.calls}/${cap.dailyCalls} calls, ${Math.round(today.tokens / 1000)}k/${cap.dailyTokens / 1000}k` : ''}${limit ? ` · ${limit}` : ''}`);
  }
  if (accounts.some((a) => a.cli === 'agy')) for (const w of readAgyUsage()) if (/gemini/i.test(w.pool)) console.log(`agy  ${w.pool} · ${w.window}: ${w.remainingPct}% left${w.resetsAt ? ` (resets ${new Date(w.resetsAt).toLocaleString('en-GB')})` : ''}`);
  const running = ledger.db.prepare("SELECT agent_id, project, at FROM calls WHERE status = 'pending' AND at >= ?").all(since(2)) as { agent_id: string; project: string | null; at: string }[];
  console.log(running.length ? `running calls: ${running.map((r) => `${r.agent_id} (${r.project ?? '?'}, ${r.at} UTC)`).join('; ')}` : 'no running calls');
}

/** A mistyped --dry must not start real work: only the flags a command has are taken. */
function known(flag: string, names: string[]): string {
  if (!names.includes(flag.slice(2))) throw new TaskError(`unknown option ${flag}`);
  return flag.slice(2);
}

function valueOf(args: string[], i: number): string {
  if (args[i] === undefined || args[i].startsWith('--')) throw new TaskError(`${args[i - 1]} needs a value`);
  return args[i];
}

/** --pack: a whole number of tokens between 5,000 and 60,000. */
function packTokens(v: string): number {
  const n = Number(v);
  if (!/^\d+$/.test(v) || n < 5_000 || n > 60_000) throw new TaskError('--pack must be a whole number between 5000 and 60000');
  return n;
}

function flags(args: string[]): Record<string, string> {
  const opt: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) continue;
    const next = args[i + 1];
    opt[args[i].slice(2)] = next && !next.startsWith('--') ? (i++, next) : ''; // bare flag: empty value
  }
  return opt;
}

/**
 * proofmill limit --repo <dir> [2m | +500k | off]: the most tokens all models together may use in this
 * project from now on. Without an amount it shows where the project stands. No model is called.
 */
function cmdLimit(args: string[]): void {
  const repo = flags(args).repo;
  const at = args.indexOf('--repo');
  const amount = args.filter((_, i) => i !== at && i !== at + 1)[0];
  if (!repo) throw new TaskError('usage: proofmill limit --repo <dir> [2m | +500k | off]');
  const dir = path.resolve(repo);
  assertAllowedProject(dir);
  const store = Store.forProject(dir);
  try {
    if (amount === 'off') store.setTokenLimit(undefined);
    else if (amount !== undefined) {
      const m = /^(\+?)(\d+(?:[.,]\d+)?)([km]?)$/i.exec(amount);
      const n = m ? Math.round(Number(m[2].replace(',', '.')) * (m[3].toLowerCase() === 'm' ? 1e6 : m[3] ? 1e3 : 1)) : 0;
      if (n < 1_000) throw new TaskError(`"${amount}" is no amount; e.g. 2m, 750k, +500k, off`);
      if (m![1] && !store.tokenLimit()) throw new TaskError('there is no limit to raise yet; set one: limit --repo <dir> 2m');
      store.setTokenLimit(n, !!m![1]);
    }
    const l = store.tokenLimit();
    const k = (x: number) => `${Math.round(x / 1000)}k`;
    console.log(l ? `token limit ${k(l.tokens)} · used ${k(l.used)} · left ${k(Math.max(0, l.tokens - l.used))}. When it is full the work stops and waits; the tokens of this chat are not counted.` : 'this project has no token limit');
  } finally {
    store.close();
  }
}

/**
 * proofmill gates --repo <dir> [--check] [--save]: the checks the engine will run in a project
 * (UAEF: gates are confirmed by the owner, not guessed silently). --check runs each once on the
 * current tree; --save writes the detected list to proofmill.gates.json so it stays fixed.
 */
function cmdGates(args: string[]): void {
  const opt = flags(args);
  if (!opt.repo) {
    console.log('usage: proofmill gates --repo <dir> [--check] [--save]');
    process.exitCode = 2;
    return;
  }
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo); // gates run project commands: blocked projects stay blocked
  const file = path.join(repo, 'proofmill.gates.json');
  const fixed = existsSync(file);
  const gates = loadGates(repo);
  console.log(fixed ? 'gates from proofmill.gates.json (confirmed):' : 'gates detected from package.json (not confirmed yet):');
  if (!gates.length) console.log('  none: the factory needs at least a test gate');
  for (const g of gates) console.log(`  ${g.kind.padEnd(9)} ${g.name.padEnd(12)} ${g.cmd} ${g.args.join(' ')}`);
  if (!gates.some((g) => g.kind === 'test')) console.log('  no test gate: tasks cannot run here yet');
  if (opt.check !== undefined) {
    for (const g of gates) {
      const r = runGate(repo, g);
      const t = r.tests ? `, ${r.tests.executed} test(s) ran, ${r.tests.failed} failed` : '';
      console.log(`  ${r.ok ? '✓' : '✗'} ${g.name}: ${r.ok ? 'passes' : r.reason ?? 'fails'}${t}`);
    }
  }
  if (opt.save !== undefined) {
    if (fixed) console.log('proofmill.gates.json already exists; edit it by hand to change it');
    else if (!gates.length) console.log('nothing to save');
    else {
      writeFileSync(file, `${JSON.stringify({ gates }, null, 2)}\n`);
      console.log(`saved ${file}; commit it so every task uses the same checks`);
    }
  }
}

/**
 * proofmill tasks --repo <dir> [--abandon N --why "..."]: the project's tasks and their state. A task still
 * "running" with no recent call was probably cut off (window closed, machine slept).
 */
function cmdTasks(args: string[]): void {
  const opt = flags(args);
  if (!opt.repo) {
    console.log('usage: proofmill tasks --repo <dir> [--abandon N --why "why it is closed"]');
    process.exitCode = 2;
    return;
  }
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  if (opt.abandon !== undefined && !/^[1-9]\d{0,8}$/.test(opt.abandon)) {
    console.log('--abandon needs a task number, e.g. --abandon 3');
    process.exitCode = 2;
    return;
  }
  const store = Store.forProject(repo);
  // A call never runs longer than the longest call timeout; past that with no new call, the
  // worker is gone (a pending row then is an orphan from a process that died mid-call).
  const staleBefore = new Date(Date.now() - (Math.max(...Object.values(CALL_TIMEOUT_MS)) + 15 * 60_000)).toISOString().replace('T', ' ').slice(0, 19);
  const lastActivity = (id: number) =>
    (store.db.prepare('SELECT MAX(at) AS a FROM (SELECT at FROM calls WHERE task_id = ? UNION ALL SELECT r.created_at FROM tasks t JOIN runs r ON r.id = t.run_id WHERE t.id = ?)').get(id, id) as { a: string | null }).a ?? '';
  try {
    if (opt.abandon !== undefined) {
      const id = Number(opt.abandon);
      const row = store.db.prepare('SELECT status FROM tasks WHERE id = ?').get(id) as { status: string } | undefined;
      const cp = checkpointOf(store, 'task', id);
      if (!row) console.log(`no task ${id}`);
      else if (cp?.data.paused && !cp.busy) reportClosed(repo, store, id, opt.why ?? ''), dropCheckpoint(store, 'task', id), console.log(`task ${id} (${shown(row.status)}) closed; continue no longer offers it, its branch is kept`);
      else if (row.status !== 'running' && row.status !== 'pending') console.log(`task ${id} is ${shown(row.status)}; only a running task can be abandoned`);
      else if (cp ? cp.busy : lastActivity(id) >= staleBefore) console.log(`task ${id} may still be running, so it is not abandoned`);
      else if (store.abandonTask(id)) {
        const file = reportClosed(repo, store, id, opt.why ?? '');
        dropCheckpoint(store, 'task', id);
        console.log(`task ${id} marked failed (abandoned); its branch, if any, is kept; report: ${file}`);
      }
      else console.log(`task ${id} finished meanwhile; nothing changed`);
      return;
    }
    const rows = store.db
      .prepare('SELECT t.id, t.title, t.risk, t.status, r.mode FROM tasks t JOIN runs r ON r.id = t.run_id ORDER BY t.id DESC LIMIT 30')
      .all() as { id: number; title: string; risk: string; status: string; mode: string }[];
    if (!rows.length) console.log('no tasks in this project yet');
    for (const r of rows) {
      const cp = checkpointOf(store, 'task', r.id);
      const stale = r.status === 'running' && (cp ? !cp.busy : lastActivity(r.id) < staleBefore);
      console.log(`#${String(r.id).padEnd(4)} ${shown(r.status).padEnd(12)} ${r.mode}/${r.risk.padEnd(6)} ${r.title}${stale || cp?.data.paused ? `  ← ${stale ? 'cut off' : 'stopped by a limit'}${cp ? '; go on: continue' : '?'}` : ''}`);
    }
  } finally {
    store.close();
  }
}

/**
 * proofmill run <quick|feature|debug> --repo <dir> [--base REF] [--risk low|medium|high] [--size S|M|L] [--rules K1,K2] [--by chat|worker] [--dry] "request"
 * --dry only shows the plan: which role resolves to which account, model and effort, and the call
 * budget. No model is called then.
 */
async function cmdRun(args: string[]): Promise<void> {
  const [modeArg, ...restArgs] = args;
  const opt: Record<string, string> = {};
  const words: string[] = [];
  for (let i = 0; i < restArgs.length; i++) {
    if (['--dry', '--go', '--ui'].includes(restArgs[i])) opt[restArgs[i].slice(2)] = '1';
    else if (restArgs[i].startsWith('--')) opt[known(restArgs[i], ['repo', 'base', 'risk', 'size', 'by', 'rules'])] = valueOf(restArgs, ++i);
    else words.push(restArgs[i]);
  }
  const mode = modeArg as Mode;
  if (!['quick', 'feature', 'debug'].includes(mode) || !opt.repo || !words.length) {
    console.log('usage: proofmill run <quick|feature|debug> --repo <dir> [--base REF] [--risk low|medium|high] [--size S|M|L] [--rules K1,K2] [--ui] [--by chat|worker] [--dry] "request"');
    process.exitCode = 2;
    return;
  }
  if (opt.size !== undefined && !['S', 'M', 'L'].includes(opt.size)) {
    console.log('--size must be S, M or L');
    process.exitCode = 2;
    return;
  }
  if (opt.by !== undefined && opt.by !== 'sohbet' && opt.by !== 'isci') {
    console.log('--by must be chat (the model in the chat writes the code) or worker');
    process.exitCode = 2;
    return;
  }
  const rules = opt.rules?.split(',').map((x) => x.trim());
  if (rules?.some((r) => !RULE_ID.test(r))) {
    console.log('--rules needs rule numbers of the plan, e.g. --rules K1,K3');
    process.exitCode = 2;
    return;
  }
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const risk = (opt.risk ?? (mode === 'quick' ? 'low' : 'medium')) as Risk;
  const request = words.join(' ');
  needsDirection(repo, opt.ui === '1');
  const store = Store.forProject(repo);
  try {
    const own = ownDispatcher(store, repo);
    const mine = settingsFor(repo);
    const { chat } = mine;
    const writer = writerFor(mine, risk);
    if (!existsSync(projectFile(repo))) console.log('no models chosen for this project; the table from the setup holds (to choose: models --repo)');
    const d = (opt.by ?? writer) === 'sohbet' ? deskDispatcher(own, repo, store, { family: chat }) : own;
    const producer = d.pick(`produce_${risk}`);
    const line = (label: string, w: { agentId: string; model: string; effort?: string; why: string }) =>
      console.log(`  ${label.padEnd(16)} ${w.agentId} · ${w.model}${w.effort ? ' · ' + w.effort : ''} — ${w.why}`);
    console.log(`plan: ${mode}, risk ${risk}, token cap ${TASK_TOKEN_CAP[risk] / 1000}k (calls at most ${mode === 'quick' ? MODE_BUDGET.quickFix : TASK_BUDGET[risk]})`);
    const robot = opt.ui === '1' && existsSync(path.join(repo, PLAY_FILE));
    if ((mode === 'feature' && (risk !== 'low' || robot)) || mode === 'debug') line(mode === 'debug' ? 'reproduction' : robot ? 'tests + robot' : 'acceptance tests', d.pick('acceptance_tests', { avoidFamily: producer.family }));
    line('produce', producer);
    const small = opt.size === 'S' && risk === 'low' && mode !== 'debug';
    line(small ? 'review (S: only if not small)' : 'review', d.pick(`review_of_${producer.family}`, { avoidFamily: producer.family }));
    if (risk !== 'low') {
      const eye = secondEye(d, producer.family, d.pick(`review_of_${producer.family}`, { avoidFamily: producer.family }));
      if (eye) line('second eye', eye);
      else console.log('  second eye       none: no other model here for a second opinion');
    }
    if (opt.dry) {
      console.log('dry run: no model called');
      return;
    }
    const size = opt.size as 'S' | 'M' | 'L' | undefined;
    const report = await runTask({ repo, base: opt.base ?? 'HEAD', mode, risk, size, request, ui: opt.ui === '1', rules, by: opt.by as 'sohbet' | 'isci' | undefined, dispatcher: d, store });
    showTask(report);
  } finally {
    store.close();
  }
}

/** Screens of an app that has an agreement are built on the direction its owner chose, not on a guess. */
function needsDirection(repo: string, ui: boolean): void {
  if (!ui || !existsSync(path.join(repo, paper(repo, 'agreement'))) || CHOSEN.test(readIf(path.join(repo, paper(repo, 'design'))) ?? '')) return;
  throw new TaskError(`no design direction is chosen yet, so no screen is built. Research (research --kind design), show the owner three real screens, then write in ${CHOSEN_HINT}. For an app whose look stays as it is: "Chosen direction: current design"`);
}

function showTask(report: TaskReport): void {
  console.log(`\n${shown(report.status)}${report.branch ? ` — branch ${report.branch}` : ''}`);
  for (const st of report.steps) console.log(`  ${st.ok ? '✓' : '✗'} ${st.step}: ${st.note.split('\n')[0]}`);
  for (const a of report.asks) console.log(`  ? ${a}`);
  if (report.replan) console.log('  ↩ back to the plan: correct the plan, have it checked with plan-check, start the part again');
  if (report.paused) console.log(`  … stopped halfway (${report.paused}); to go on: continue --task ${report.taskId}`);
  if (report.status !== 'tamamlandi') process.exitCode = 1;
  console.log(`report: ${report.reportFile}`);
}

function showTeam(r: TeamReport): void {
  console.log(`\n${r.parts.filter((p) => p.ok).length}/${r.parts.length} parts joined${r.branch ? ` — branch ${r.branch}` : ''}`);
  for (const { part, held } of r.stuck) console.log(`? ${part.id}: ${part.note}${held.length ? ` (bekleyen: ${held.join(', ')})` : ''}`);
  if (r.untested.length) console.log(`✗ rule without a test: ${r.untested.join(', ')}; the work does not count as finished`);
  console.log(`report: ${r.file}`);
  if (!r.ok) process.exitCode = 1;
}

/**
 * proofmill continue --repo DIR [--task N | --team N] [--by chat|worker]: goes on with work that was cut
 * off or stopped by a limit, after its last finished stage. Without a number: the only one there is.
 */
async function cmdResume(args: string[]): Promise<void> {
  const { opt } = parse(args);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'task', 'team', 'by']);
  if (!opt.repo || (opt.task && opt.team) || [opt.task, opt.team].some((n) => n !== undefined && !/^[1-9]\d{0,8}$/.test(n)) || (opt.by !== undefined && !['sohbet', 'isci'].includes(opt.by))) {
    throw new TaskError('usage: proofmill continue --repo <dir> [--task N | --team N] [--by chat|worker]');
  }
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const store = Store.forProject(repo);
  try {
    let pick: { kind: 'task' | 'ekip'; id: number } | undefined = opt.task ? { kind: 'task', id: Number(opt.task) } : opt.team ? { kind: 'ekip', id: Number(opt.team) } : undefined;
    if (!pick) {
      const all = checkpoints(store);
      const free = all.filter((w) => !w.busy);
      if (free.length !== 1) {
        for (const w of all) console.log(`  --${w.kind} ${w.id}  ${w.busy ? 'running' : 'can go on'}  ${'options' in w.data ? w.data.options.request.split('\n')[0].slice(0, 80) : w.data.parts.map((p) => p.id).join(', ').slice(0, 80)}`);
        console.log(free.length ? 'several pieces of work stopped halfway; give its number' : 'no work stopped halfway');
        if (free.length) process.exitCode = 2;
        return;
      }
      pick = { kind: free[0].kind, id: free[0].id };
    }
    const own = ownDispatcher(store, repo);
    if (pick.kind === 'ekip') return showTeam(await resumeTeam({ repo, runId: pick.id, dispatcher: own, store, onJoined: keeper(repo).onJoined }));
    const mine = settingsFor(repo);
    const { chat } = mine;
    const had = checkpointOf(store, 'task', pick.id)?.data.options;
    const by = opt.by ?? had?.by ?? writerFor(mine, had?.risk ?? 'medium');
    showTask(await resumeTask({ repo, taskId: pick.id, dispatcher: by === 'sohbet' ? deskDispatcher(own, repo, store, { family: chat }) : own, store }));
  } finally {
    store.close();
  }
}

/** proofmill deliver --repo DIR --task N | --team N [--approved]: hands verified work over as the agreement says. */
function cmdDeliver(args: string[]): void {
  const approved = args.includes('--approved');
  const opt = flags(args.filter((a) => a !== '--approved'));
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'task', 'team']);
  const n = opt.task ?? opt.team;
  if (!opt.repo || !n || (opt.task !== undefined && opt.team !== undefined) || !/^[1-9]\d{0,8}$/.test(n)) throw new TaskError('usage: proofmill deliver --repo <dir> --task N | --team N [--approved]');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const store = Store.forProject(repo);
  try {
    const r = deliver({ repo, store, kind: opt.task ? 'task' : 'ekip', id: Number(n), approved, say: (l) => console.log(`… ${l}`) });
    const where = { dal: 'stays on its branch', github: `${r.into} is on GitHub; the main branch did not change`, birlestir: `merged into ${r.into}`, gonder: `merged into ${r.into} and pushed` }[r.at];
    console.log(`${r.ok ? '✓' : '✗ not delivered;'} ${where}${r.commit ? ` (${r.commit.slice(0, 8)})` : ''}`);
    for (const note of r.notes) console.log(`  ${note}`);
    if (r.ok && r.at !== 'dal' && existsSync(path.join(repo, paper(repo, 'agreement'))) && !readyNow(repo)?.ok) console.log('  the full product check did not pass or did not run on this version: do not call the whole app finished, run `ready --repo` first');
    if (!r.ok) process.exitCode = 1;
  } finally {
    store.close();
  }
}

/** proofmill github --repo DIR [--name NAME] [--approved]: opens a private repository for a project that has none. */
function cmdGithub(args: string[]): void {
  const approved = args.includes('--approved');
  const opt = flags(args.filter((a) => a !== '--approved'));
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'name']);
  if (!opt.repo) throw new TaskError('usage: proofmill github --repo <dir> [--name NAME] [--approved]');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const r = openRepo({ repo, into: mainBranch(makeGit(ensureNoPushHooks(repo)), repo), name: opt.name, approved });
  r.lines.forEach((l) => console.log(l));
  if (!r.ok) process.exitCode = 1;
}

/** Sends the joined branch to GitHub after every part, when the project's work goes there. A failure never stops the work. */
function keeper(repo: string): { onJoined: (branch: string, commit: string, base: string) => void; from?: string; notes: () => string[]; say: (base: string) => string } {
  let want: string;
  try {
    want = deliveryOf(repo);
  } catch (e) {
    if (!(e instanceof TaskError)) throw e;
    want = e.message; // no main branch, or a line nobody can read: work goes on, nothing is sent
  }
  const goes = want === 'github' || want === 'gonder';
  const trouble = goes ? originTrouble(makeGit(ensureNoPushHooks(repo)), repo) : undefined;
  let last: string | undefined = trouble;
  let failed = 0;
  const k = {
    from: undefined as string | undefined,
    notes: () => (last ? [`the work is only on this computer, it did not go to GitHub: ${last}${last === NO_ORIGIN ? ` "${repo}"` : ''}`] : []),
    say: (base: string) => (!goes ? `the work stays on this computer (Delivery: ${shown(want)})` : trouble ? k.notes()[0] : unsent(repo, base) ? `! ${unsent(repo, base)} commit(s) of yours are not on GitHub; until you push them this work has no copy there either` : `every finished part goes to GitHub${want === 'gonder' ? '; when all are finished they are merged into the main branch' : ' (on its own branch; the main branch does not change)'}`),
    onJoined(branch: string, commit: string, base: string) {
      if (!goes || trouble || failed >= 2) return; // a dead network costs minutes each time; the hand-over tries once more
      try {
        last = sendBranch({ repo, branch, commit, base: k.from ?? base });
      } catch (e) {
        last = (e as Error).message.split('\n')[0];
      }
      failed = last ? failed + 1 : 0;
      console.log(last ? `! ${k.notes()[0]}` : `… ${branch} GitHub'da (${commit.slice(0, 8)})`);
    },
  };
  return k;
}

/** proofmill rules --repo DIR: runs the tests and the robot, then says which rules of the plan a passing one carries. */
function cmdRules(args: string[]): void {
  const { opt } = parse(args);
  if (!opt.repo) throw new TaskError('usage: proofmill rules --repo <dir>');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const rules = rulesIn(repo);
  if (!rules.length) throw new TaskError('the plan has no numbered rules; write them in docs/proofmill/plan.md as "- K1: ..."');
  const gates = loadGates(repo).filter((g) => g.kind === 'test' || g.kind === 'play');
  const runs = new Map<string, GateResult>(gates.map((g) => [g.name, runGate(repo, g)]));
  const files = spawnSync('git', ['-c', 'core.quotePath=false', 'ls-files', '--cached', '--others', '--exclude-standard'], { cwd: repo, encoding: 'utf8', windowsHide: true }).stdout.split('\n').filter((f) => f && TEST_FILE.test(f));
  const bare = rulesWithoutTest(rules, passedNames(repo, gates, runs, files));
  for (const r of rules) console.log(`${r.untestable ? '·' : bare.includes(r) ? '✗' : '✓'} ${r.id}: ${r.text.slice(0, 120)}${r.untestable ? '  (untestable)' : bare.includes(r) ? '  ← has no passing test' : ''}`);
  for (const [name, r] of runs) if (!r.ok) console.log(`✗ ${name}: ${r.reason ?? 'fails'}`);
  console.log(bare.length ? `${bare.length}/${rules.length} rules have no passing test; the work does not count as finished` : 'every rule that can be tested has a passing test');
  if (bare.length || [...runs.values()].some((r) => !r.ok)) process.exitCode = 1;
}

async function cmdSkills(sub: string | undefined): Promise<void> {
  const reg = loadRegistry();
  if (sub === 'sync') {
    const r = await syncSkills(SKILL_CACHE, reg);
    console.log(`synced ${r.synced.length}, already current ${r.skipped.length}, failed ${r.failed.length}`);
    for (const f of r.failed) console.log('  FAILED ' + f);
    if (r.failed.length) process.exitCode = 1;
    return;
  }
  for (const s of reg.skills) console.log(`${s.id.padEnd(20)} ${s.steps.join(',').padEnd(12)} ${readCached(SKILL_CACHE, s.id) ? 'ready' : 'not synced'}`);
}

// proofmill review [--role factory_self_review] [--base REF] [--paths a,b] [--pack TOKENS] [--dry] [--partial] [--out file] "request"
// Account, model and effort come only from the owner's settings.
async function cmdReview(args: string[]): Promise<void> {
  const opt: Record<string, string> = {};
  if (args.some((a) => ['--agent', '--model', '--effort'].includes(a))) {
    throw new Error('account/model/effort are set in `proofmill setup`, not by flags');
  }
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry' || args[i] === '--partial') opt[args[i].slice(2)] = '1';
    else if (args[i].startsWith('--')) opt[known(args[i], ['role', 'base', 'paths', 'pack', 'out'])] = valueOf(args, ++i);
    else words.push(args[i]);
  }
  const r = await runReview({
    cwd: process.cwd(),
    request: words.join(' ') || 'Review the current changes.',
    role: opt.role,
    diffBase: opt.base,
    paths: opt.paths ? opt.paths.split(',') : undefined,
    packTokens: opt.pack === undefined ? undefined : packTokens(opt.pack),
    dryRun: 'dry' in opt,
    allowPartial: 'partial' in opt,
  });
  const report = JSON.stringify(r, null, 2);
  if (opt.out) writeFileSync(opt.out, report);
  console.log(report);
  if (!r.ok) process.exitCode = 1;
}

/** Flags with a value, the bare ones named in `bare`, and the remaining words. */
function parse(args: string[], bare: string[] = []): { opt: Record<string, string>; words: string } {
  const opt: Record<string, string> = {};
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const name = args[i].startsWith('--') ? args[i].slice(2) : undefined;
    if (name === undefined) words.push(args[i]);
    else if (bare.includes(name)) opt[name] = '1';
    else if (args[i + 1] === undefined || args[i + 1].startsWith('--')) throw new TaskError(`--${name} needs a value`);
    else opt[name] = args[++i];
  }
  return { opt, words: words.join(' ').trim() };
}

/** --go is what earlier versions needed; it changes nothing now. */
const STEP_FLAGS = ['dry', 'go'];

const readIf = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined);

/** Runs one of the steps around the code; --dry only shows which model would be asked. */
async function step(repoArg: string | undefined, opt: Record<string, string>, fn: (c: StepContext) => Promise<StepResult>): Promise<void> {
  const go = !('dry' in opt);
  if (!repoArg) throw new TaskError('--repo <dir> is needed');
  const repo = path.resolve(repoArg);
  if (!existsSync(repo)) throw new TaskError(`${repo} does not exist`);
  assertAllowedProject(repo);
  const store = go ? Store.forProject(repo) : new Store(':memory:');
  try {
    const own = settingsFor(repo);
    const ideaRoles = Object.keys(own.policy.roles).filter((r) => r.startsWith('idea_'));
    const r = await fn({ repo, store, dispatcher: ownDispatcher(store, repo), go, ideaRoles, chat: own.chat });
    for (const p of r.planned) console.log(`  ${p.role.padEnd(12)} ${p.worker}: ~${Math.round(p.expectedInput / 1000)}k input${p.note ? ` (${p.note})` : ''}`);
    for (const l of r.lines) console.log(`  ${l}`);
    for (const f of r.files) console.log(`  written: ${f}`);
    if (!go && r.planned.length) console.log('dry run: no model called');
    if (go && !r.ok) process.exitCode = 1;
  } finally {
    store.close();
  }
}

/** proofmill idea --repo DIR [--research FILE] [--mine FILE] [--dry] "idea": --mine is the chat's own idea, argued over with the rest. */
async function cmdIdea(args: string[]): Promise<void> {
  const { opt, words } = parse(args, STEP_FLAGS);
  if (!words) throw new TaskError('usage: proofmill idea --repo <dir> [--research FILE] [--mine FILE] [--dry] "idea"');
  await step(opt.repo, opt, (c) => ideaStep(c, words, opt.research ? readFileSync(opt.research, 'utf8') : '', opt.mine ? readFileSync(opt.mine, 'utf8') : ''));
}

/**
 * proofmill research --repo DIR --kind idea|plan|design|bug|facts [--like "english words"] [--genre games] [--dry] "question"
 * A design question needs --like: what to search the store for, so the models look at real screens.
 */
async function cmdResearch(args: string[]): Promise<void> {
  const { opt, words } = parse(args, STEP_FLAGS);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'kind', 'like', 'genre', ...STEP_FLAGS]);
  if (!words || !['fikir', 'plan', 'tasarim', 'hata', 'bilgi'].includes(opt.kind)) throw new TaskError('usage: proofmill research --repo <dir> --kind <idea|plan|design|bug|facts> [--like "english words for the store"] [--genre games] [--dry] "question"');
  if (opt.kind === 'tasarim' && !opt.like) throw new TaskError('a design research looks at real screens: add --like "a few english words for the store search", e.g. --like "habit tracker"');
  const genre = genreOf(opt.genre);
  await step(opt.repo, opt, (c) => researchStep(c, opt.kind as ResearchKind, words, { pictures: 8, trend: () => trendPack({ like: opt.like, genre }) }));
}

/**
 * proofmill study --repo DIR --from <https address | file | folder> [--look "words,in,the,code"] [--dry] "question"
 * How does one part of an existing product work? Looks from outside, then one model explains it.
 */
async function cmdStudy(args: string[]): Promise<void> {
  const { opt, words } = parse(args, STEP_FLAGS);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'from', 'look', ...STEP_FLAGS]);
  if (!words || !opt.from) throw new TaskError('usage: proofmill study --repo <dir> --from <https address | file | folder> [--look "words,to,find,in,its,code"] [--dry] "which part, and what you want to know"');
  const look = [...new Set((opt.look ?? '').split(',').map((x) => x.trim()).filter((x) => x.length > 2))].slice(0, 12);
  await step(opt.repo, opt, async (c) => {
    try {
      return await studyStep(c, opt.from, words, look);
    } catch (e) {
      if (e instanceof PolicyError) throw e;
      throw new TaskError(`study: ${(e as Error).message.split('\n')[0]}`);
    }
  });
}

/** proofmill tools [--install]: the optional helper that finds the signs of a template on the screens. */
function cmdTools(args: string[]): void {
  const { opt } = parse(args, ['install']);
  for (const k of Object.keys(opt)) known(`--${k}`, ['install']);
  if ('install' in opt) {
    try {
      console.log(`✓ ${installDetector()}`);
    } catch (e) {
      throw new TaskError((e as Error).message);
    }
  } else console.log(detector() ? '✓ design detector: installed' : '· design detector: not installed; install it with: proofmill tools --install (about 30 MB, only into Proofmill\'s own folder)');
}

/** A kind of app by name or by the store's number; undefined = the whole store. */
function genreOf(word: string | undefined): number | undefined {
  if (word === undefined) return undefined;
  const n = Object.hasOwn(GENRES, word) ? GENRES[word] : /^6\d{3}$/.test(word) ? Number(word) : undefined;
  if (n === undefined) throw new TaskError(`--genre: ${Object.keys(GENRES).join(', ')}, or the store's number such as 6014`);
  return n;
}

/** proofmill trend [--genre games] [--like "words"]: today's lists, saved once a day; with --like also screens. No model is called. */
async function cmdTrend(args: string[]): Promise<void> {
  const { opt } = parse(args);
  for (const k of Object.keys(opt)) known(`--${k}`, ['genre', 'like']);
  const p = await trendPack({ genre: genreOf(opt.genre), like: opt.like, pictures: !!opt.like });
  console.log(p.text);
  for (const s of p.shots) console.log(`screen: ${s.file} (${s.app}: ${s.why})`);
  if (p.missing.length) console.log(`sources that did not answer: ${p.missing.join(', ')}`);
}

/** Keeps the trend lists going while the factory works anyway. Never holds the work up and never fails it. */
const keepTrends = (): Promise<unknown> => Promise.race([today().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000).unref())]);

/** proofmill plan-check --repo DIR [--plan FILE] [--answers FILE] [--dry]: --answers is the planner's reply to the gaps of the last check. */
async function cmdPlanCheck(args: string[]): Promise<void> {
  const { opt } = parse(args, STEP_FLAGS);
  await step(opt.repo, opt, (c) => {
    const plan = readIf(path.resolve(c.repo, opt.plan ?? 'docs/proofmill/plan.md'));
    if (!plan?.trim()) throw new TaskError('no plan found; write docs/proofmill/plan.md or pass --plan FILE');
    const open = openBranches(c.repo);
    if (open?.length) throw new TaskError(`not settled in ${QUESTIONS_FILE}: ${open.map((b) => `${b} (${BRANCHES[b]})`).join('; ')}. Ask the user, find it out or decide it, and write how: "- ${open[0]} (user|found|decided|not needed): ..."`);
    if (!open) console.log(`  no ${QUESTIONS_FILE}: whether everything was asked cannot be checked`);
    const rules = planRules(plan);
    console.log(rules.length ? `  numbered rules: ${rules.length}${rules.some((r) => r.untestable) ? `, untestable: ${rules.filter((r) => r.untestable).map((r) => r.id).join(', ')}` : ''}` : '  the plan has no numbered rules; the test of a rule not written as "- K1: ..." cannot be followed');
    return planCheckStep(c, plan, { decisions: decisionsSection(c.repo), answers: opt.answers ? readFileSync(opt.answers, 'utf8') : undefined, agreement: readIf(path.join(c.repo, paper(c.repo, 'agreement'))), design: readIf(path.join(c.repo, paper(c.repo, 'design'))), repoMap: buildRepoMap({ cwd: c.repo, maxTokens: 3_000 }).text });
  });
}

/** What the owner said yes to at the end of the questions, on one page. */


/** proofmill done --repo DIR --task N "report": the chat hands its code back to the waiting task. */
function cmdDone(args: string[]): void {
  const { opt, words } = parse(args);
  if (!opt.repo || !/^[1-9]\d{0,8}$/.test(opt.task ?? '') || !words) throw new TaskError('usage: proofmill done --repo <dir> --task N "what changed, what you ran, what is left"');
  if (!handBack(path.resolve(opt.repo), Number(opt.task), words)) throw new TaskError(`task ${opt.task} is not waiting for the chat`);
  console.log(`task ${opt.task}: handed back, the checks run now`);
}

/** proofmill look --repo DIR [--shots DIR] [--producer gpt|gemini|claude] [--dry] */
async function cmdLook(args: string[]): Promise<void> {
  const { opt } = parse(args, STEP_FLAGS);
  if (opt.producer && !['gpt', 'gemini', 'claude'].includes(opt.producer)) throw new TaskError('--producer must be gpt, gemini or claude');
  await step(opt.repo, opt, (c) => {
    const dir = path.resolve(c.repo, opt.shots ?? PLAY_DIR);
    const shots = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.png')).sort().map((f) => path.join(dir, f)) : [];
    if (!shots.length) throw new TaskError(`no screenshots in ${dir}; run proofmill play first`);
    return lookStep(c, shots, { plan: readIf(path.join(c.repo, 'docs/proofmill/plan.md')) ?? 'none written', design: readIf(path.join(c.repo, paper(c.repo, 'design'))), producerFamily: opt.producer ?? (settingsFor(c.repo).writer === 'sohbet' ? c.chat : c.dispatcher.pick('produce_medium').family) })
      .then((r) => { if (c.go && !opt.shots) noteLook(c.repo, r.ok); return r; });
  });
}

/** proofmill setup [--save] ["test=gemini usage=gpt:plenty ..."]: one screen; --save skips the question. */
async function cmdSetup(args: string[]): Promise<number> {
  const { opt, words } = parse(args, ['save']);
  return runSetup({ save: 'save' in opt, words });
}

/**
 * proofmill team --repo DIR [--parts FILE] [--base REF] [--only a,b] [--parallel N] [--dry]: the parts
 * of a plan at the same time, one worker each, joined on one branch as they pass.
 */
async function cmdTeam(args: string[]): Promise<void> {
  const { opt } = parse(args, STEP_FLAGS);
  if (!opt.repo) throw new TaskError('usage: proofmill team --repo <dir> [--parts docs/proofmill/parts.json] [--base REF] [--only a,b] [--parallel N] [--dry]');
  if (opt.parallel !== undefined && !/^[1-5]$/.test(opt.parallel)) throw new TaskError('--parallel must be 1 to 5');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const text = readIf(path.resolve(repo, opt.parts ?? paper(repo, 'parts')));
  if (!text) throw new TaskError('no parts found; write docs/proofmill/parts.json: [{"id":"login","request":"...","risk":"low","ui":true,"after":[]}]');
  const parts = readParts(text);
  needsDirection(repo, parts.some((p) => p.ui));
  const parallel = Number(opt.parallel ?? settingsFor(repo).parallel);
  const store = Store.forProject(repo);
  try {
    const dispatcher = ownDispatcher(store, repo);
    if ('dry' in opt) {
      for (const p of parts) {
        const w = dispatcher.pick(`produce_${p.risk ?? 'medium'}`);
        console.log(`  ${p.id.padEnd(16)} ${w.agentId} · ${w.model}${w.effort ? ` · ${w.effort}` : ''}${p.after?.length ? ` · after: ${p.after.join(', ')}` : ''}`);
      }
      chainWarnings(parts).forEach((l) => console.log(l));
      console.log(keeper(repo).say(opt.base ?? 'HEAD'));
      console.log(needsNote(repo));
      console.log(`at most ${parallel} worker(s) at once\ndry run: no model called`);
      return;
    }
    const keep = keeper(repo);
    console.log(keep.say(opt.base ?? 'HEAD'));
    console.log(needsNote(repo));
    const r = await runTeam({ onJoined: keep.onJoined, repo, base: opt.base ?? 'HEAD', parts, only: opt.only?.split(',').map((x) => x.trim()), parallel, dispatcher, store });
    showTeam(r);
  } finally {
    store.close();
  }
}

/**
 * proofmill night --repo DIR [--parts FILE] [--base REF] [--hours N]: unattended work from the parts of the
 * plan to the finished product. No model waits; one is woken only by an event. Ends with one summary.
 */
async function cmdNight(args: string[]): Promise<void> {
  const { opt } = parse(args, STEP_FLAGS);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'parts', 'base', 'hours', ...STEP_FLAGS]);
  if (!opt.repo) throw new TaskError('usage: proofmill night --repo <dir> [--parts docs/proofmill/parts.json] [--base REF] [--hours 12] [--dry]');
  if (opt.hours !== undefined && !/^([1-9]|1\d|2[0-4])$/.test(opt.hours)) throw new TaskError('--hours must be 1 to 24');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const text = readIf(path.resolve(repo, opt.parts ?? paper(repo, 'parts')));
  if (!text) throw new TaskError('no parts found; write docs/proofmill/parts.json first (see proofmill team)');
  const parts = readParts(text);
  needsDirection(repo, parts.some((p) => p.ui));
  const store = Store.forProject(repo);
  try {
    const mine = settingsFor(repo);
    const dispatcher = () => ownDispatcher(store, repo);
    if ('dry' in opt) {
      const d = dispatcher();
      const who = (role: string) => { try { const w = d.pick(role); return `${w.agentId} · ${w.model}${w.effort ? ` · ${w.effort}` : ''}`; } catch (e) { return `none (${(e as Error).message})`; } };
      for (const p of parts) console.log(`  ${p.id.padEnd(16)} ${who(`produce_${p.risk ?? 'medium'}`)}`);
      console.log(`  watch            ${who('watch')}\n  if it cannot     ${who('watch_hard')}`);
      chainWarnings(parts).forEach((l) => console.log(l));
      console.log(keeper(repo).say(opt.base ?? 'HEAD'));
      console.log(needsNote(repo));
      console.log('dry run: no model called');
      return;
    }
    const other = nightPid(repo);
    if (other) throw new TaskError(`a night run already works in this project (process ${other}); see it with: panel --repo "${repo}"`);
    await keepTrends();
    const began = Date.now();
    const keep = keeper(repo);
    console.log(keep.say(opt.base ?? 'HEAD'));
    console.log(needsNote(repo));
    keep.from = resolveCommit(repo, opt.base ?? 'HEAD');
    const common = { repo, store, parallel: mine.parallel, onJoined: keep.onJoined };
    const r = await runNight({
      repo, store, parts, base: opt.base ?? 'HEAD', dispatcher, hours: opt.hours ? Number(opt.hours) : undefined,
      start: (x) => runTeam({ ...common, ...x, dispatcher: dispatcher() }),
      goOn: (runId) => resumeTeam({ onJoined: keep.onJoined, repo, store, runId, dispatcher: dispatcher() }),
      remarks: () => [...keep.notes(), ...(Date.parse(readNeeds(repo)?.approvedAt ?? '') > began ? ['note: the criteria changed during the work; parts finished before that were written to the old ones, the score uses the new ones'] : [])],
      whole: (branch, earlier) => wholeCheck(repo, branch, store, earlier),
      handOver: (runId, risky) => {
        const want = deliveryOf(repo);
        if (risky && want === 'gonder') return { waits: `work with accounts, payments or deleting data is not pushed without your approval; to approve: deliver --repo "${repo}" --team ${runId} --approved` };
        return deliver({ repo, store, kind: 'ekip', id: runId, from: keep.from, say: (l) => console.log(`… ${l}`) });
      },
      halt: () => process.exit(3),
    });
    console.log(`\n${readSummary(r.file)}\nsummary: ${r.file}`);
    if (!r.ok) process.exitCode = 1;
  } finally {
    store.close();
  }
}

/** The robot, another model's look and the finished-product check, in a copy of the joined branch. */
async function wholeCheck(repo: string, branch: string, store: Store, earlier?: ScoreCard): Promise<Whole> {
  const wt = openTaskWorktree(repo, { name: `night-${Date.now().toString(36)}`, base: branch });
  try {
    linkNodeModules(wt);
    const missing: string[] = [];
    let shots: string[] = [];
    if (existsSync(path.join(wt.dir, PLAY_FILE))) {
      try {
        const shown = await play(wt.dir, { bot: false });
        // A phone first: that is where most people are, and only eight pictures are looked at.
        shots = shown.shots.filter((f) => !/ERROR/.test(f)).sort((a, b) => Number(path.basename(b).startsWith('phone')) - Number(path.basename(a).startsWith('phone')));
        if (shots.length) {
          const d = ownDispatcher(store, repo);
          const l = await lookStep({ repo: wt.dir, store, dispatcher: d, go: true }, shots, { plan: readIf(path.join(wt.dir, 'docs/proofmill/plan.md')) ?? 'none written', design: readIf(path.join(wt.dir, paper(wt.dir, 'design'))), producerFamily: d.pick('produce_medium').family });
          noteLook(wt.dir, l.ok);
          if (!l.ok) missing.push(...l.lines.filter((x) => !x.startsWith('minor')));
        }
      } catch (e) {
        missing.push(`the screens could not be looked at: ${(e as Error).message.split('\n')[0]}`);
      }
    }
    // The check plays again and clears the old pictures, so the judges' ones are put aside first.
    const aside = path.join(wt.dir, '.proofmill', 'score-screens');
    mkdirSync(aside, { recursive: true });
    shots = shots.slice(0, 8).map((f) => { const to = path.join(aside, path.basename(f)); cpSync(f, to); return to; });
    // What the reviews left open is sorted on the joined code; what has to be fixed comes back as ready-made parts.
    const d = ownDispatcher(store, repo);
    try {
      (await leftoverStep({ repo: wt.dir, store, dispatcher: d, go: true }, { head: headOf(wt.dir), producerFamily: d.pick('produce_medium').family })).lines.forEach((l) => console.log(`  ${l}`));
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      console.log(`  the leftover findings could not be sorted: ${e.message}`);
    }
    const r = await readyCheck(wt.dir, { say: (l) => console.log(`… ${l}`), keepIn: repo, store });
    let rated: Pick<Whole, 'card' | 'lifts'> = {};
    if (r.ok && !missing.length) {
      const s = await rate(wt.dir, repo, store, shots, r.lines, earlier);
      s.lines.forEach((l) => console.log(`  ${l}`));
      if (s.card) { const l = liftsOf(s.card); rated = { card: s.card, lifts: l.worker }; r.lines.push(...l.owner.map((x) => ({ id: 'score', label: 'Score', state: 'senin' as const, note: x }))); }
      else missing.push(`could not be scored: ${s.lines[0] ?? 'the model gave no answer'}`);
    }
    return {
      ...rated,
      ...(r.unfixed?.length ? { leftover: leftoverParts(r.unfixed) } : {}),
      ok: r.ok && !missing.length && !!rated.card?.ok,
      missing: [...missing, ...r.lines.filter((l) => l.state === 'eksik' && !(l.id === 'looked' && missing.length)).map((l) => `${l.label}: ${l.note}`)],
      checked: r.lines.filter((l) => l.state === 'tamam').map((l) => `${l.label}: ${l.note}`),
      owner: r.lines.filter((l) => l.state === 'senin' || l.state === 'muaf').map((l) => `${l.label}: ${l.state === 'muaf' ? 'not done, reason: ' : ''}${l.note}`),
    };
  } finally {
    removeWorktree(wt);
  }
}

/**
 * proofmill leftovers --repo DIR [--dry]: sorts what the reviews left open against today's code and writes the
 * parts that fix it. With the owner's answer: --close ID or --fix ID, and --why "...".
 */
async function cmdLeftover(args: string[]): Promise<void> {
  const { opt } = parse(args, STEP_FLAGS);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'close', 'fix', 'why', ...STEP_FLAGS]);
  const id = opt.close ?? opt.fix;
  if (!opt.repo || (opt.close && opt.fix) || !!id !== !!opt.why || (id && 'dry' in opt)) throw new TaskError('usage: proofmill leftovers --repo <dir> [--dry] | --close ID --why "the owner\'s reason" | --fix ID --why "what the owner wants"');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const store = Store.forProject(repo);
  try {
    if (id) {
      const f = leftovers(store, repo).find((x) => x.tag === id);
      if (!f) throw new TaskError(`no open finding ${id}`);
      sortFinding(store, f.id, { move: opt.close ? 'leave' : 'fix', why: opt.why, ...(opt.fix ? { how: opt.why } : {}), sortedAt: headOf(repo), by: OWNER });
    }
    const mine = settingsFor(repo);
    const dispatcher = ownDispatcher(store, repo);
    const go = !('dry' in opt);
    const r = id ? { ok: true, planned: [], lines: [] } : await leftoverStep({ repo, store, dispatcher, go }, { head: headOf(repo), producerFamily: mine.writer === 'sohbet' ? mine.chat : dispatcher.pick('produce_medium').family });
    for (const p of r.planned) console.log(`  ${p.worker}: ~${Math.round(p.expectedInput / 1000)}k input (${p.note})`);
    r.lines.forEach((l) => console.log(`  ${l}`));
    const all = leftovers(store, repo);
    leftoverText(all).forEach((l) => console.log(l));
    if (!all.length) console.log('no findings left by the reviews');
    if (!go) { if (r.planned.length) console.log('dry run: no model called'); return; }
    // Only a test that passes now takes one off the list, so the project's own checks run; no model does.
    const gates = all.some((f) => f.move === 'fix' && f.red) ? loadGates(repo).filter((g) => g.kind === 'test' || g.kind === 'play') : [];
    const runs = new Map(gates.map((g) => [g.name, runGate(repo, g)]));
    const files = spawnSync('git', ['-c', 'core.quotePath=false', 'ls-files'], { cwd: repo, encoding: 'utf8', windowsHide: true }).stdout.split('\n').filter((f) => f && TEST_FILE.test(f));
    const { unfixed } = standing(all, passedNames(repo, gates, runs, files));
    if (unfixed.length) {
      const file = path.join(repo, '.proofmill', 'leftovers.json');
      writeFileSync(file, JSON.stringify(leftoverParts(unfixed), null, 2));
      console.log(`to fix them: team --repo "${repo}" --parts .proofmill/leftovers.json`);
    }
    if (!r.ok) process.exitCode = 1;
  } finally {
    store.close();
  }
}

/** The scores, for an app in `dir` that belongs to the project `home` (the same folder outside the night). */
function rate(dir: string, home: string, store: Store, images: string[], measured: ReadyLine[] | undefined, earlier: ScoreCard | undefined, go = true) {
  const d = ownDispatcher(store, home);
  return scoreStep({ repo: dir, store, dispatcher: d, go }, {
    images, measured, earlier, keepIn: home, plan: readIf(path.join(dir, 'docs/proofmill/plan.md')) ?? 'none written', design: readIf(path.join(dir, paper(dir, 'design'))),
    agreement: readIf(path.join(dir, paper(dir, 'agreement'))), producerFamily: settingsFor(home).writer === 'sohbet' ? settingsFor(home).chat : d.pick('produce_medium').family,
  });
}

/**
 * proofmill score --repo DIR [--again] [--dry]: two models score the finished app (design, technology, code,
 * speed, security, hook, coming back), argue once, and say what lifts every area under 8. After that work
 * the same command scores only what was under 8; --again scores everything again.
 */
async function cmdScore(args: string[]): Promise<void> {
  const { opt } = parse(args, [...STEP_FLAGS, 'again']);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'again', ...STEP_FLAGS]);
  await step(opt.repo, opt, (c) => {
    const dir = path.join(c.repo, PLAY_DIR);
    const shots = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.png') && !/ERROR/.test(f)).sort((a, b) => Number(b.startsWith('phone')) - Number(a.startsWith('phone')) || a.localeCompare(b)).map((f) => path.join(dir, f)) : [];
    if (!shots.length && existsSync(path.join(c.repo, PLAY_FILE))) throw new TaskError('no screenshots yet; run proofmill play first, so the judges see the real screens');
    const measured = readyNow(c.repo)?.lines;
    if (c.go && !measured) console.log('  note: the full product check did not run on this version; if `ready` runs first, the score rests on what was measured');
    return rate(c.repo, c.repo, c.store, shots, measured, 'again' in opt ? undefined : readCard(c.repo), c.go);
  });
}

/** proofmill adopt --repo DIR [--save]: an app that already exists: what can be checked today, what is missing. No model is called. */
function cmdAdopt(args: string[]): void {
  const { opt } = parse(args, ['save']);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'save']);
  if (!opt.repo) throw new TaskError('usage: proofmill adopt --repo <dir> [--save]');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const a = adopt(repo, { save: 'save' in opt });
  a.lines.forEach((l) => console.log(l));
  a.written.forEach((f) => console.log(`written: ${f} (commit it)`));
  console.log(a.ready ? 'ready: `play`, `ready` and `score` measure how it is today; choose from there what to do' : 'no new work starts before the ✗ lines are done');
  if (!a.ready) process.exitCode = 1;
}

/** proofmill panel --repo DIR [--port 4777] [--open] [--phone]: a page that shows how far the work is, and where the owner changes the criteria and the models. */
async function cmdPanel(args: string[]): Promise<void> {
  const { opt } = parse(args, ['open', 'phone']);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'port', 'open', 'phone']);
  if (opt.port !== undefined && !(/^\d{4,5}$/.test(opt.port) && Number(opt.port) < 65_536)) throw new TaskError('--port must be 1024 to 65535');
  const named = opt.repo ?? projects()[0];
  if (!named) throw new TaskError('no project yet: proofmill panel --repo <dir> [--port 4777] [--open] [--phone]');
  const repo = path.resolve(named);
  assertAllowedProject(repo);
  const phone = 'phone' in opt ? tailscale() : undefined;
  if ('phone' in opt && !phone) throw new TaskError('--phone needs Tailscale on this computer, installed and signed in (tailscale.com/download); the phone itself needs nothing');
  let said = '';
  const p = await openPanel(repo, { port: opt.port ? Number(opt.port) : 4777, phone, onPhone: (a) => {
    const line = a.url ? `on the phone: ${a.url} (open to the internet, entered with your password; the computer has to stay awake)` : a.allow ? `allow it once: ${a.allow}` : a.error ? `the phone address could not be opened: ${a.error}` : '';
    if (line && line !== said) console.log(said = line);
  } });
  console.log(`live page: ${p.url} (this computer; Ctrl+C closes it)`);
  if (phone && !hasPassword()) console.log('for the phone, first set a password on this page under "Phone"; the address opens after that');
  if ('open' in opt) spawnSync(process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open', [p.url], { windowsHide: true });
}

/** proofmill play --repo DIR [--no-bot]: the robot user. No model is called. */
async function cmdPlay(args: string[]): Promise<void> {
  const { opt } = parse(args, ['no-bot']);
  if (!opt.repo) throw new TaskError('usage: proofmill play --repo <dir> [--no-bot]');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  let r;
  try {
    r = await play(repo, { bot: !('no-bot' in opt) });
  } catch (e) {
    console.log(`✗ the robot could not play: ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }
  for (const p of r.problems) console.log(`✗ ${p}`);
  for (const n of r.notes) console.log(`· ${n}`);
  console.log(r.ok ? `robot user: no problem found, ${r.shots.length} picture(s) in ${PLAY_DIR}` : `robot user: ${r.problems.length} problem(s), pictures in ${PLAY_DIR}`);
  if (!r.ok) process.exitCode = 1;
}

/** proofmill ready --repo DIR: is it a finished product? Tests, rules, the robot in every size and state, and what a store asks for. No model is called. */
async function cmdReady(args: string[]): Promise<void> {
  const { opt } = parse(args);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo']);
  if (!opt.repo) throw new TaskError('usage: proofmill ready --repo <dir>');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const r = await readyCheck(repo, { say: (l) => console.log(`… ${l}`) });
  readyText(r).forEach((l) => console.log(l));
  if (!r.ok) process.exitCode = 1;
}

/**
 * proofmill directions --repo DIR: opens every docs/proofmill/directions/*.html, one real screen per design
 * direction, on a phone and takes its picture. No model is called.
 */
async function cmdDirections(args: string[]): Promise<void> {
  const { opt } = parse(args);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo']);
  if (!opt.repo) throw new TaskError('usage: proofmill directions --repo <dir>');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const dir = paper(repo, 'directions');
  const pages = existsSync(path.join(repo, dir)) ? readdirSync(path.join(repo, dir)).filter((f) => f.endsWith('.html')).sort() : [];
  if (pages.length < 2) throw new TaskError(`${dir} holds ${pages.length} screen(s); write one .html per direction, three in all`);
  const r = await play(repo, { bot: false, config: { static: dir, open: `/${pages[0]}`, words: { max: 45 }, flows: pages.map((f) => ({ name: f.replace(/\.html$/, ''), steps: [{ open: `/${f}` }, { wait: 900 }, { shot: 'screen' }] })) } });
  for (const p of r.problems) console.log(`✗ ${p}`);
  for (const s of r.shots.filter((f) => /phone-.*-screen\.png$/.test(f))) console.log(`picture: ${s}`);
  if (!r.ok) process.exitCode = 1;
}

/** proofmill doctor: can each account start and write a file? No model is called. */
/** --permission: Windows may show its administrator window for the codex sandbox. */
async function cmdDoctor(mayAsk: boolean): Promise<void> {
  const own = hasSettings() ? readSettings() : undefined;
  const found = (await detect({ tryAccounts: true, mayAsk })).filter((f) => !own || own.accounts.some((a) => a.id === f.id));
  foundLines(found).forEach((l) => console.log(l));
  // A model that left the list fails every call; better to hear it here.
  const gone = new Set<string>();
  for (const role of Object.values(own?.policy.roles ?? {})) for (const u of role.use) {
    const accounts = u.agent.startsWith('pool:') ? own!.policy.pools[u.agent.slice(5)].accounts : [u.agent];
    for (const f of found) if (accounts.includes(f.id) && f.signedIn && !f.models.includes(u.model)) gone.add(`${f.id}: ${u.model}`);
  }
  if (gone.size) console.log(`model no longer listed: ${[...gone].join(', ')}; set up again: ${SETUP}`);
  if (!own) console.log(`not set up yet: ${SETUP}`);
  const tried = found.filter((f) => f.works);
  if (gone.size || found.some((f) => !f.signedIn) || (tried.length && !tried.some((f) => f.works!.ok))) process.exitCode = 1;
}

/** proofmill new DIR --title "Name": a small web project with tests, a build and the robot user ready. */
function cmdNew(args: string[]): void {
  const { opt, words } = parse(args);
  if (!words || !opt.title) throw new TaskError('usage: proofmill new <dir> --title "App name"   (phone app: npx create-expo-app@latest)');
  const dir = path.resolve(words);
  if (existsSync(dir) && readdirSync(dir).length) throw new TaskError(`${dir} is not empty`);
  assertAllowedProject(path.dirname(dir));
  const name = path.basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
  const title = opt.title.replace(/[<>&"]/g, '');
  cpSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'web'), dir, { recursive: true });
  renameSync(path.join(dir, '_gitignore'), path.join(dir, '.gitignore'));
  for (const f of ['package.json', 'index.html', 'docs/proofmill/plan.md', 'docs/proofmill/agreement.md']) {
    const file = path.join(dir, f);
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('{{name}}', name).replaceAll('{{title}}', title));
  }
  for (const a of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', 'Start from the proofmill web template']]) {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new TaskError(`git ${a[0]} failed: ${r.stderr.trim()}`);
  }
  console.log(`created ${dir}\nnext: npm install there and commit package-lock.json, then proofmill gates --repo "${dir}" --check`);
}

/** proofmill check --repo DIR [--base REF]: checks a small change against the state before it and pairs the screens. No model is called. */
async function cmdCheck(args: string[]): Promise<void> {
  const { opt } = parse(args);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'base']);
  if (!opt.repo) throw new TaskError('usage: proofmill check --repo <dir> [--base REF]');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const r = await smallCheck(repo, { since: opt.base, say: (l) => console.log(`… ${l}`) });
  console.log(`${r.files.length} file(s) changed: ${r.files.slice(0, 8).join(', ')}${r.files.length > 8 ? ' …' : ''}`);
  for (const g of r.gates) console.log(`${g.ok ? '✓' : '✗'} ${g.name}: ${g.note.split('\n')[0]}`);
  if (r.page) {
    console.log(`screens: ${r.changed.length} changed, ${r.added.length} new, ${r.gone.length} gone, ${r.same} the same${r.changed.length ? `\n  look at: ${[...r.changed, ...r.added].join(', ')}` : ''}`);
    console.log(`side by side: ${r.page}`);
  } else console.log('no robot flows; the screens were not compared');
  console.log(r.ok ? 'no test broke' : 'this change broke something; fix it or take it back');
  if (!r.ok) process.exitCode = 1;
}

/**
 * proofmill make --repo DIR --kind image|text (--out FILE "request" | --list FILE) [--ref a.png,b.png] [--dry]:
 * pictures or texts by the model chosen for them. --list: [{"out":"img/a.png","request":"..."}], at most 8.
 */
async function cmdMake(args: string[]): Promise<void> {
  const { opt, words } = parse(args, STEP_FLAGS);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'kind', 'out', 'list', 'ref', ...STEP_FLAGS]);
  if (!['gorsel', 'metin'].includes(opt.kind) || !opt.list === !(opt.out && words)) throw new TaskError('usage: proofmill make --repo <dir> --kind <image|text> (--out FILE "request" | --list FILE) [--ref a.png,b.png] [--dry]');
  let items: MakeItem[] = [{ out: opt.out, request: words }];
  if (opt.list) {
    try {
      items = JSON.parse(readFileSync(opt.list, 'utf8')) as MakeItem[];
    } catch (e) {
      throw new TaskError(`--list: ${(e as Error).message}`);
    }
    if (!Array.isArray(items) || items.some((i) => typeof i?.out !== 'string' || typeof i.request !== 'string' || !i.request.trim())) throw new TaskError('--list must be [{"out":"file","request":"..."}]');
  }
  await step(opt.repo, opt, (c) => {
    if (!jobNeeded(c.repo, opt.kind as 'gorsel' | 'metin')) throw new TaskError(`this project's list says it needs no such work; if that changed, the owner can switch it on in the panel or with: needs --repo <dir>`);
    const own = settingsFor(c.repo).answers.set?.[opt.kind];
    if (opt.kind === 'metin' && (!own || own === 'sohbet')) throw new TaskError('the texts are the chat\'s job here; write them yourself, or choose a model: models --repo <dir> --save "text=claude"');
    if (opt.kind === 'gorsel' && (own === 'sohbet' || own === 'yok')) throw new TaskError(own === 'yok' ? 'drawing is switched off for this project' : 'pictures are the chat\'s job here: use your own tool');
    return makeStep(c, opt.kind as 'gorsel' | 'metin', items, { plan: readIf(path.join(c.repo, 'docs/proofmill/plan.md')), design: readIf(path.join(c.repo, paper(c.repo, 'design'))), refs: opt.ref?.split(',').map((f) => path.resolve(f.trim())) }).catch((e: Error) => { throw e instanceof PolicyError ? e : new TaskError(e.message); });
  });
}

/** proofmill models --repo DIR [--save] ["image=gpt text=claude critical=claude:opus ..."]: the models of this project. */
async function cmdModels(args: string[]): Promise<void> {
  const { opt, words } = parse(args, ['save']);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'save']);
  if (!opt.repo) throw new TaskError('usage: proofmill models --repo <dir> [--save] ["image=gpt text=claude critical=claude:opus backup=gemini ceiling=sonnet:medium ban=opus"]');
  const repo = path.resolve(opt.repo);
  if (!existsSync(repo)) throw new TaskError(`${repo} does not exist`);
  assertAllowedProject(repo);
  await projectModels(repo, { words, save: 'save' in opt });
  const n = readNeeds(repo);
  if (n) console.log(`\nJobs this project does not need: ${n.jobs.filter((j) => !j.needed).map((j) => JOB_NAMES[j.id]).join(', ') || 'none'}`);
}

/**
 * proofmill needs --repo DIR ["what is wanted"] [--feature] [--dry]: two models list what this work needs and
 * what it will be judged by. Without words it shows the list. --set FILE takes a changed list; --approved
 * makes the draft count, after the owner's yes.
 */
async function cmdNeeds(args: string[]): Promise<void> {
  const { opt, words } = parse(args, [...STEP_FLAGS, 'feature', 'approved']);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'feature', 'set', 'approved', ...STEP_FLAGS]);
  if (!opt.repo || [!!words, !!opt.set, 'approved' in opt].filter(Boolean).length > 1) throw new TaskError('usage: proofmill needs --repo <dir> [--feature] [--dry] "what is wanted" | --set FILE | --approved');
  const repo = path.resolve(opt.repo);
  if (!existsSync(repo)) throw new TaskError(`${repo} does not exist`);
  assertAllowedProject(repo);
  if (words) {
    await step(opt.repo, opt, (c) => needsStep(c, words, { feature: 'feature' in opt, agreement: readIf(path.join(repo, paper(repo, 'agreement'))), map: 'feature' in opt ? buildRepoMap({ cwd: repo, maxTokens: 2_000 }).text : undefined }));
    if (!('dry' in opt)) console.log(`\nshow it to the user; when they say yes: needs --repo "${repo}" --approved. To change it: on the page or with --set.`);
    return;
  }
  if (opt.set) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(opt.set, 'utf8'));
    } catch (e) {
      throw new TaskError(`--set: ${(e as Error).message}`);
    }
    needsLines(saveDraft(repo, raw)).forEach((l) => console.log(l));
    console.log('\ndraft; --approved when the user says yes');
    return;
  }
  const draft = readDraft(repo);
  if ('approved' in opt) {
    if (!draft) throw new TaskError('there is no draft to approve; make one first: needs --repo <dir> "what is wanted"');
    approve(repo, draft);
    console.log('list approved; the work is done and scored by it');
    return;
  }
  const n = readNeeds(repo);
  if (n) needsLines(n).forEach((l) => console.log(l));
  if (draft) { console.log(`${n ? '\n' : ''}Draft that waits for approval`); needsLines(draft).forEach((l) => console.log(l)); }
  if (!n && !draft) console.log('no list; the score uses the same 7 topics for everybody. To make one: needs --repo <dir> "what is wanted"');
}

/** Said before work starts, while the list can still be made. */
const needsNote = (repo: string): string => (readNeeds(repo) ? 'criteria: the list the user approved' : `! no approved criteria for this work${readDraft(repo) ? ' (a draft waits for approval)' : ''}; the score uses the same 7 topics for everybody`);

const [cmd, ...rest] = commandWords(process.argv.slice(2));
try {
const named = rest[rest.indexOf('--repo') + 1];
if (rest.includes('--repo') && named) note(named); // so the page shows it
switch (cmd) {
  case 'setup': process.exitCode = await cmdSetup(rest); break;
  case 'models': await cmdModels(rest); break;
  case 'needs': await cmdNeeds(rest); break;
  case 'check': await cmdCheck(rest); break;
  case 'make': await cmdMake(rest); break;
  case 'team': await cmdTeam(rest); break;
  case 'skills': await cmdSkills(rest[0]); break;
  case 'review': await cmdReview(rest); break;
  case 'run': await cmdRun(rest); break;
  case 'status': cmdStatus(); break;
  case 'doctor': await cmdDoctor(rest.includes('--permission')); break;
  case 'new': cmdNew(rest); break;
  case 'idea': await cmdIdea(rest); break;
  case 'research': await cmdResearch(rest); break;
  case 'study': await cmdStudy(rest); break;
  case 'tools': cmdTools(rest); break;
  case 'trend': await cmdTrend(rest); break;
  case 'plan-check': await cmdPlanCheck(rest); break;
  case 'continue': await cmdResume(rest); break;
  case 'rules': cmdRules(rest); break;
  case 'deliver': cmdDeliver(rest); break;
  case 'github': cmdGithub(rest); break;
  case 'done': cmdDone(rest); break;
  case 'ready': await cmdReady(rest); break;
  case 'directions': await cmdDirections(rest); break;
  case 'night': await cmdNight(rest); break;
  case 'leftovers': await cmdLeftover(rest); break;
  case 'score': await cmdScore(rest); break;
  case 'adopt': cmdAdopt(rest); break;
  case 'panel': await cmdPanel(rest); break;
  case 'play': await cmdPlay(rest); break;
  case 'look': await cmdLook(rest); break;
  case 'gates': cmdGates(rest); break;
  case 'tasks': cmdTasks(rest); break;
  case 'limit': cmdLimit(rest); break;
  default:
    console.log('usage: proofmill <setup | status | doctor | new DIR --title NAME | idea | research | study | plan-check | play | look (each with --repo DIR) | needs --repo DIR | models --repo DIR | make --repo DIR --kind <image|text> | check --repo DIR | gates --repo DIR | tasks --repo DIR | limit --repo DIR | continue --repo DIR | rules --repo DIR | leftovers --repo DIR | github --repo DIR | deliver --repo DIR | team --repo DIR | done --repo DIR --task N "report" | skills [sync] | tools [--install] | review | run <quick|feature|debug> ...>');
    process.exitCode = cmd ? 1 : 0;
}
} catch (e) {
  // Refusals (blocked project, bad input) are messages for the owner, not stack traces.
  if (e instanceof TaskError || e instanceof PolicyError || e instanceof SettingsError || e instanceof NeedsError) {
    console.log(`refused: ${e.message}`);
    process.exitCode = 2;
  } else throw e;
}
