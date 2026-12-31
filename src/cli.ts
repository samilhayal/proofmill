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
import { ideaStep, lookStep, makeStep, planCheckStep, type MakeItem, researchStep, type ResearchKind, type StepContext, type StepResult } from './engine/steps.ts';
import { DESIGN_FILE } from './engine/stages/produce.ts';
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
import { firstNames } from './words.ts';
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
  const fmtReset = (sec: number) => new Date(sec * 1000).toLocaleString('tr-TR', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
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
      ? `limit 5s %${p5}${p5 && l.primary ? ` (sıfırlanma ${fmtReset(l.primary.resetsAt)})` : ''} · hafta %${p7}${p7 && l.secondary ? ` (sıfırlanma ${fmtReset(l.secondary.resetsAt)})` : ''} · okuma ${new Date(l.at).toLocaleString('tr-TR')}`
      : home ? 'limit okuması yok' : '';
    console.log(`${a.id.padEnd(13)} proofmill: 5s ${u5.calls} çağrı/${Math.round(u5.tokens / 1000)}k · 7g ${u7.calls}/${Math.round(u7.tokens / 1000)}k${cap ? ` · bugün ${today.calls}/${cap.dailyCalls} çağrı, ${Math.round(today.tokens / 1000)}k/${cap.dailyTokens / 1000}k` : ''}${limit ? ` · ${limit}` : ''}`);
  }
  if (accounts.some((a) => a.cli === 'agy')) for (const w of readAgyUsage()) if (/gemini/i.test(w.pool)) console.log(`agy  ${w.pool} · ${w.window}: %${w.remainingPct} kaldı${w.resetsAt ? ` (sıfırlanma ${new Date(w.resetsAt).toLocaleString('tr-TR')})` : ''}`);
  const running = ledger.db.prepare("SELECT agent_id, project, at FROM calls WHERE status = 'pending' AND at >= ?").all(since(2)) as { agent_id: string; project: string | null; at: string }[];
  console.log(running.length ? `süren çağrılar: ${running.map((r) => `${r.agent_id} (${r.project ?? '?'}, ${r.at} UTC)`).join('; ')}` : 'süren çağrı yok');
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
    if (amount === 'off' || amount === 'kapat') store.setTokenLimit(undefined);
    else if (amount !== undefined) {
      const m = /^(\+?)(\d+(?:[.,]\d+)?)([km]?)$/i.exec(amount);
      const n = m ? Math.round(Number(m[2].replace(',', '.')) * (m[3].toLowerCase() === 'm' ? 1e6 : m[3] ? 1e3 : 1)) : 0;
      if (n < 1_000) throw new TaskError(`"${amount}" is no amount; e.g. 2m, 750k, +500k, off`);
      if (m![1] && !store.tokenLimit()) throw new TaskError('there is no limit to raise yet; set one: limit --repo <dir> 2m');
      store.setTokenLimit(n, !!m![1]);
    }
    const l = store.tokenLimit();
    const k = (x: number) => `${Math.round(x / 1000)}k`;
    console.log(l ? `token sınırı ${k(l.tokens)} · kullanılan ${k(l.used)} · kalan ${k(Math.max(0, l.tokens - l.used))}. Dolunca iş durur ve bekler; bu sohbetin kendi tokenı sayılmaz.` : 'bu projede token sınırı yok');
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
      else if (cp?.data.paused && !cp.busy) reportClosed(repo, store, id, opt.neden ?? ''), dropCheckpoint(store, 'task', id), console.log(`task ${id} (${row.status}) closed; devam no longer offers it, its branch is kept`);
      else if (row.status !== 'running' && row.status !== 'pending') console.log(`task ${id} is ${row.status}; only a running task can be abandoned`);
      else if (cp ? cp.busy : lastActivity(id) >= staleBefore) console.log(`task ${id} may still be running, so it is not abandoned`);
      else if (store.abandonTask(id)) {
        const file = reportClosed(repo, store, id, opt.neden ?? '');
        dropCheckpoint(store, 'task', id);
        console.log(`task ${id} marked basarisiz (abandoned); its branch, if any, is kept; report: ${file}`);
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
      console.log(`#${String(r.id).padEnd(4)} ${r.status.padEnd(12)} ${r.mode}/${r.risk.padEnd(6)} ${r.title}${stale || cp?.data.paused ? `  ← ${stale ? 'cut off' : 'stopped by a limit'}${cp ? '; go on: devam' : '?'}` : ''}`);
    }
  } finally {
    store.close();
  }
}

/**
 * proofmill run <quick|feature|debug> --repo <dir> [--base REF] [--risk low|medium|high] [--size S|M|L] [--rules K1,K2] [--by sohbet|isci] [--dry] "request"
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
    if (!existsSync(projectFile(repo))) console.log('bu proje için model seçilmedi; kurulumdaki tablo geçerli (seçmek için: modeller --repo)');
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
  if (!ui || !existsSync(path.join(repo, AGREEMENT)) || CHOSEN.test(readIf(path.join(repo, DESIGN_FILE)) ?? '')) return;
  throw new TaskError(`no design direction is chosen yet, so no screen is built. Research (research --kind design), show the owner three real screens, then write in ${CHOSEN_HINT}. For an app whose look stays as it is: "Seçilen yön: mevcut tasarım"`);
}

function showTask(report: TaskReport): void {
  console.log(`\n${report.status}${report.branch ? ` — branch ${report.branch}` : ''}`);
  for (const st of report.steps) console.log(`  ${st.ok ? '✓' : '✗'} ${st.step}: ${st.note.split('\n')[0]}`);
  for (const a of report.asks) console.log(`  ? ${a}`);
  if (report.replan) console.log('  ↩ plana dönüyor: planı düzelt, plan-check ile denetlet, parçayı yeniden başlat');
  if (report.paused) console.log(`  … yarıda durdu (${report.paused}); sürdürmek için: devam --task ${report.taskId}`);
  if (report.status !== 'tamamlandi') process.exitCode = 1;
  console.log(`report: ${report.reportFile}`);
}

function showTeam(r: TeamReport): void {
  console.log(`\n${r.parts.filter((p) => p.ok).length}/${r.parts.length} parça birleşti${r.branch ? ` — branch ${r.branch}` : ''}`);
  for (const { part, held } of r.stuck) console.log(`? ${part.id}: ${part.note}${held.length ? ` (bekleyen: ${held.join(', ')})` : ''}`);
  if (r.untested.length) console.log(`✗ denemesi olmayan kural: ${r.untested.join(', ')}; iş bitmiş sayılmaz`);
  console.log(`report: ${r.file}`);
  if (!r.ok) process.exitCode = 1;
}

/**
 * proofmill devam --repo DIR [--task N | --ekip N] [--by sohbet|isci]: goes on with work that was cut
 * off or stopped by a limit, after its last finished stage. Without a number: the only one there is.
 */
async function cmdResume(args: string[]): Promise<void> {
  const { opt } = parse(args);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'task', 'ekip', 'by']);
  if (!opt.repo || (opt.task && opt.ekip) || [opt.task, opt.ekip].some((n) => n !== undefined && !/^[1-9]\d{0,8}$/.test(n)) || (opt.by !== undefined && !['sohbet', 'isci'].includes(opt.by))) {
    throw new TaskError('usage: proofmill continue --repo <dir> [--task N | --team N] [--by chat|worker]');
  }
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const store = Store.forProject(repo);
  try {
    let pick: { kind: 'task' | 'ekip'; id: number } | undefined = opt.task ? { kind: 'task', id: Number(opt.task) } : opt.ekip ? { kind: 'ekip', id: Number(opt.ekip) } : undefined;
    if (!pick) {
      const all = checkpoints(store);
      const free = all.filter((w) => !w.busy);
      if (free.length !== 1) {
        for (const w of all) console.log(`  --${w.kind} ${w.id}  ${w.busy ? 'çalışıyor' : 'sürdürülebilir'}  ${'options' in w.data ? w.data.options.request.split('\n')[0].slice(0, 80) : w.data.parts.map((p) => p.id).join(', ').slice(0, 80)}`);
        console.log(free.length ? 'birden çok iş yarıda; numarasını ver' : 'yarıda kalan iş yok');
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

/** proofmill deliver --repo DIR --task N | --ekip N [--approved]: hands verified work over as the agreement says. */
function cmdDeliver(args: string[]): void {
  const approved = args.includes('--approved');
  const opt = flags(args.filter((a) => a !== '--approved'));
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'task', 'ekip']);
  const n = opt.task ?? opt.ekip;
  if (!opt.repo || !n || (opt.task !== undefined && opt.ekip !== undefined) || !/^[1-9]\d{0,8}$/.test(n)) throw new TaskError('usage: proofmill deliver --repo <dir> --task N | --team N [--approved]');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const store = Store.forProject(repo);
  try {
    const r = deliver({ repo, store, kind: opt.task ? 'task' : 'ekip', id: Number(n), approved, say: (l) => console.log(`… ${l}`) });
    const where = { dal: 'dalda duruyor', github: `${r.into} dalı GitHub'da; ana dal değişmedi`, birlestir: `${r.into} dalına birleşti`, gonder: `${r.into} dalına birleşti ve gönderildi` }[r.at];
    console.log(`${r.ok ? '✓' : '✗ teslim edilmedi;'} ${where}${r.commit ? ` (${r.commit.slice(0, 8)})` : ''}`);
    for (const note of r.notes) console.log(`  ${note}`);
    if (r.ok && r.at !== 'dal' && existsSync(path.join(repo, AGREEMENT)) && !readyNow(repo)?.ok) console.log('  tam ürün kontrolü bu hâliyle geçmedi ya da koşmadı: bütün uygulama için "bitti" deme, önce `tam --repo`');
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
    notes: () => (last ? [`iş yalnız bu bilgisayarda, GitHub'a gitmedi: ${last}${last === NO_ORIGIN ? ` "${repo}"` : ''}`] : []),
    say: (base: string) => (!goes ? `iş bu bilgisayarda kalır (Teslim: ${want})` : trouble ? k.notes()[0] : unsent(repo, base) ? `! ${unsent(repo, base)} commit'in GitHub'da yok; onları göndermeden bu işin yedeği de gitmez` : `biten her parça GitHub'a gider${want === 'gonder' ? '; hepsi bitince ana dala birleşir' : ' (kendi dalında; ana dal değişmez)'}`),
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

/** proofmill kurallar --repo DIR: runs the tests and the robot, then says which rules of the plan a passing one carries. */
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
  for (const r of rules) console.log(`${r.untestable ? '·' : bare.includes(r) ? '✗' : '✓'} ${r.id}: ${r.text.slice(0, 120)}${r.untestable ? '  (denenemez)' : bare.includes(r) ? '  ← geçen bir denemesi yok' : ''}`);
  for (const [name, r] of runs) if (!r.ok) console.log(`✗ ${name}: ${r.reason ?? 'fails'}`);
  console.log(bare.length ? `${bare.length}/${rules.length} kuralın geçen denemesi yok; iş bitmiş sayılmaz` : 'denenebilen her kuralın geçen bir denemesi var');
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
    for (const p of r.planned) console.log(`  ${p.role.padEnd(12)} ${p.worker}: ~${Math.round(p.expectedInput / 1000)}k giriş${p.note ? ` (${p.note})` : ''}`);
    for (const l of r.lines) console.log(`  ${l}`);
    for (const f of r.files) console.log(`  yazıldı: ${f}`);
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
 * proofmill research --repo DIR --kind fikir|plan|tasarim|hata|bilgi [--like "english words"] [--genre oyun] [--dry] "question"
 * A design question needs --like: what to search the store for, so the models look at real screens.
 */
async function cmdResearch(args: string[]): Promise<void> {
  const { opt, words } = parse(args, STEP_FLAGS);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'kind', 'like', 'genre', ...STEP_FLAGS]);
  if (!words || !['fikir', 'plan', 'tasarim', 'hata', 'bilgi'].includes(opt.kind)) throw new TaskError('usage: proofmill research --repo <dir> --kind <idea|plan|design|bug|facts> [--like "english words for the store"] [--genre oyun] [--dry] "question"');
  if (opt.kind === 'tasarim' && !opt.like) throw new TaskError('a design research looks at real screens: add --like "a few english words for the store search", e.g. --like "habit tracker"');
  const genre = genreOf(opt.genre);
  await step(opt.repo, opt, (c) => researchStep(c, opt.kind as ResearchKind, words, { pictures: 8, trend: () => trendPack({ like: opt.like, genre }) }));
}

/** A kind of app by name or by the store's number; undefined = the whole store. */
function genreOf(word: string | undefined): number | undefined {
  if (word === undefined) return undefined;
  const n = Object.hasOwn(GENRES, word) ? GENRES[word] : /^6\d{3}$/.test(word) ? Number(word) : undefined;
  if (n === undefined) throw new TaskError(`--genre: ${Object.keys(GENRES).join(', ')}, or the store's number such as 6014`);
  return n;
}

/** proofmill trend [--genre oyun] [--like "words"]: today's lists, saved once a day; with --like also screens. No model is called. */
async function cmdTrend(args: string[]): Promise<void> {
  const { opt } = parse(args);
  for (const k of Object.keys(opt)) known(`--${k}`, ['genre', 'like']);
  const p = await trendPack({ genre: genreOf(opt.genre), like: opt.like, pictures: !!opt.like });
  console.log(p.text);
  for (const s of p.shots) console.log(`ekran: ${s.file} (${s.app}: ${s.why})`);
  if (p.missing.length) console.log(`cevap vermeyen kaynak: ${p.missing.join(', ')}`);
}

/** Keeps the trend lists going while the factory works anyway. Never holds the work up and never fails it. */
const keepTrends = (): Promise<unknown> => Promise.race([today().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000).unref())]);

/** proofmill plan-check --repo DIR [--plan FILE] [--answers FILE] [--dry]: --answers is the planner's reply to the gaps of the last check. */
async function cmdPlanCheck(args: string[]): Promise<void> {
  const { opt } = parse(args, STEP_FLAGS);
  await step(opt.repo, opt, (c) => {
    const plan = readIf(path.resolve(c.repo, opt.plan ?? 'docs/proofmill/plan.md'));
    if (!plan?.trim()) throw new TaskError('no plan found; write docs/proofmill/plan.md or pass --plan FILE');
    const rules = planRules(plan);
    console.log(rules.length ? `  numaralı kural: ${rules.length}${rules.some((r) => r.untestable) ? `, denenemez: ${rules.filter((r) => r.untestable).map((r) => r.id).join(', ')}` : ''}` : '  planda numaralı kural yok; "- K1: ..." diye yazılmayan kuralın denemesi izlenemez');
    return planCheckStep(c, plan, { decisions: decisionsSection(c.repo), answers: opt.answers ? readFileSync(opt.answers, 'utf8') : undefined, agreement: readIf(path.join(c.repo, AGREEMENT)), design: readIf(path.join(c.repo, DESIGN_FILE)), repoMap: buildRepoMap({ cwd: c.repo, maxTokens: 3_000 }).text });
  });
}

/** What the owner said yes to at the end of the questions, on one page. */
const AGREEMENT = 'docs/proofmill/anlasma.md';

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
    return lookStep(c, shots, { plan: readIf(path.join(c.repo, 'docs/proofmill/plan.md')) ?? 'none written', design: readIf(path.join(c.repo, DESIGN_FILE)), producerFamily: opt.producer ?? (settingsFor(c.repo).writer === 'sohbet' ? c.chat : c.dispatcher.pick('produce_medium').family) })
      .then((r) => { if (c.go && !opt.shots) noteLook(c.repo, r.ok); return r; });
  });
}

/** proofmill setup [--save] ["test=gemini kota=gpt:bol ..."]: one screen; --save skips the question. */
async function cmdSetup(args: string[]): Promise<number> {
  const { opt, words } = parse(args, ['save']);
  return runSetup({ save: 'save' in opt, words });
}

/**
 * proofmill ekip --repo DIR [--parts FILE] [--base REF] [--only a,b] [--parallel N] [--dry]: the parts
 * of a plan at the same time, one worker each, joined on one branch as they pass.
 */
async function cmdTeam(args: string[]): Promise<void> {
  const { opt } = parse(args, STEP_FLAGS);
  if (!opt.repo) throw new TaskError('usage: proofmill team --repo <dir> [--parts docs/proofmill/parcalar.json] [--base REF] [--only a,b] [--parallel N] [--dry]');
  if (opt.parallel !== undefined && !/^[1-5]$/.test(opt.parallel)) throw new TaskError('--parallel must be 1 to 5');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const text = readIf(path.resolve(repo, opt.parts ?? 'docs/proofmill/parcalar.json'));
  if (!text) throw new TaskError('no parts found; write docs/proofmill/parcalar.json: [{"id":"giris","request":"...","risk":"low","ui":true,"after":[]}]');
  const parts = readParts(text);
  needsDirection(repo, parts.some((p) => p.ui));
  const parallel = Number(opt.parallel ?? settingsFor(repo).parallel);
  const store = Store.forProject(repo);
  try {
    const dispatcher = ownDispatcher(store, repo);
    if ('dry' in opt) {
      for (const p of parts) {
        const w = dispatcher.pick(`produce_${p.risk ?? 'medium'}`);
        console.log(`  ${p.id.padEnd(16)} ${w.agentId} · ${w.model}${w.effort ? ` · ${w.effort}` : ''}${p.after?.length ? ` · önce: ${p.after.join(', ')}` : ''}`);
      }
      chainWarnings(parts).forEach((l) => console.log(l));
      console.log(keeper(repo).say(opt.base ?? 'HEAD'));
      console.log(needsNote(repo));
      console.log(`aynı anda en çok ${parallel} işçi\ndry run: no model called`);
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
 * proofmill gece --repo DIR [--parts FILE] [--base REF] [--hours N]: unattended work from the parts of the
 * plan to the finished product. No model waits; one is woken only by an event. Ends with one summary.
 */
async function cmdNight(args: string[]): Promise<void> {
  const { opt } = parse(args, STEP_FLAGS);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'parts', 'base', 'hours', ...STEP_FLAGS]);
  if (!opt.repo) throw new TaskError('usage: proofmill night --repo <dir> [--parts docs/proofmill/parcalar.json] [--base REF] [--hours 12] [--dry]');
  if (opt.hours !== undefined && !/^([1-9]|1\d|2[0-4])$/.test(opt.hours)) throw new TaskError('--hours must be 1 to 24');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const text = readIf(path.resolve(repo, opt.parts ?? 'docs/proofmill/parcalar.json'));
  if (!text) throw new TaskError('no parts found; write docs/proofmill/parcalar.json first (see proofmill team)');
  const parts = readParts(text);
  needsDirection(repo, parts.some((p) => p.ui));
  const store = Store.forProject(repo);
  try {
    const mine = settingsFor(repo);
    const dispatcher = () => ownDispatcher(store, repo);
    if ('dry' in opt) {
      const d = dispatcher();
      const who = (role: string) => { try { const w = d.pick(role); return `${w.agentId} · ${w.model}${w.effort ? ` · ${w.effort}` : ''}`; } catch (e) { return `yok (${(e as Error).message})`; } };
      for (const p of parts) console.log(`  ${p.id.padEnd(16)} ${who(`produce_${p.risk ?? 'medium'}`)}`);
      console.log(`  nöbetçi          ${who('watch')}\n  çözemezse        ${who('watch_hard')}`);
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
      remarks: () => [...keep.notes(), ...(Date.parse(readNeeds(repo)?.approvedAt ?? '') > began ? ['bilgi: kriterler iş sürerken değişti; daha önce biten parçalar eski kriterlere göre yazıldı, puan yenisine göre'] : [])],
      whole: (branch, earlier) => wholeCheck(repo, branch, store, earlier),
      handOver: (runId, risky) => {
        const want = deliveryOf(repo);
        if (risky && want === 'gonder') return { waits: `hesap, ödeme ya da veri silme içeren iş senin onayın olmadan gönderilmez; onaylarsan: deliver --repo "${repo}" --team ${runId} --approved` };
        return deliver({ repo, store, kind: 'ekip', id: runId, from: keep.from, say: (l) => console.log(`… ${l}`) });
      },
      halt: () => process.exit(3),
    });
    console.log(`\n${readSummary(r.file)}\nözet: ${r.file}`);
    if (!r.ok) process.exitCode = 1;
  } finally {
    store.close();
  }
}

/** The robot, another model's look and the finished-product check, in a copy of the joined branch. */
async function wholeCheck(repo: string, branch: string, store: Store, earlier?: ScoreCard): Promise<Whole> {
  const wt = openTaskWorktree(repo, { name: `gece-${Date.now().toString(36)}`, base: branch });
  try {
    linkNodeModules(wt);
    const missing: string[] = [];
    let shots: string[] = [];
    if (existsSync(path.join(wt.dir, PLAY_FILE))) {
      try {
        const shown = await play(wt.dir, { bot: false });
        // A phone first: that is where most people are, and only eight pictures are looked at.
        shots = shown.shots.filter((f) => !/HATA/.test(f)).sort((a, b) => Number(path.basename(b).startsWith('telefon')) - Number(path.basename(a).startsWith('telefon')));
        if (shots.length) {
          const d = ownDispatcher(store, repo);
          const l = await lookStep({ repo: wt.dir, store, dispatcher: d, go: true }, shots, { plan: readIf(path.join(wt.dir, 'docs/proofmill/plan.md')) ?? 'none written', design: readIf(path.join(wt.dir, DESIGN_FILE)), producerFamily: d.pick('produce_medium').family });
          noteLook(wt.dir, l.ok);
          if (!l.ok) missing.push(...l.lines.filter((x) => !x.startsWith('minor')));
        }
      } catch (e) {
        missing.push(`ekranlara bakılamadı: ${(e as Error).message.split('\n')[0]}`);
      }
    }
    // The check plays again and clears the old pictures, so the judges' ones are put aside first.
    const aside = path.join(wt.dir, '.proofmill', 'puan-ekran');
    mkdirSync(aside, { recursive: true });
    shots = shots.slice(0, 8).map((f) => { const to = path.join(aside, path.basename(f)); cpSync(f, to); return to; });
    // What the reviews left open is sorted on the joined code; what has to be fixed comes back as ready-made parts.
    const d = ownDispatcher(store, repo);
    try {
      (await leftoverStep({ repo: wt.dir, store, dispatcher: d, go: true }, { head: headOf(wt.dir), producerFamily: d.pick('produce_medium').family })).lines.forEach((l) => console.log(`  ${l}`));
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
      console.log(`  kalan bulgular ayrılamadı: ${e.message}`);
    }
    const r = await readyCheck(wt.dir, { say: (l) => console.log(`… ${l}`), keepIn: repo, store });
    let rated: Pick<Whole, 'card' | 'lifts'> = {};
    if (r.ok && !missing.length) {
      const s = await rate(wt.dir, repo, store, shots, r.lines, earlier);
      s.lines.forEach((l) => console.log(`  ${l}`));
      if (s.card) { const l = liftsOf(s.card); rated = { card: s.card, lifts: l.worker }; r.lines.push(...l.owner.map((x) => ({ id: 'puan', label: 'Puan', state: 'senin' as const, note: x }))); }
      else missing.push(`puanlanamadı: ${s.lines[0] ?? 'model cevap vermedi'}`);
    }
    return {
      ...rated,
      ...(r.unfixed?.length ? { leftover: leftoverParts(r.unfixed) } : {}),
      ok: r.ok && !missing.length && !!rated.card?.ok,
      missing: [...missing, ...r.lines.filter((l) => l.state === 'eksik' && !(l.id === 'bakis' && missing.length)).map((l) => `${l.label}: ${l.note}`)],
      checked: r.lines.filter((l) => l.state === 'tamam').map((l) => `${l.label}: ${l.note}`),
      owner: r.lines.filter((l) => l.state === 'senin' || l.state === 'muaf').map((l) => `${l.label}: ${l.state === 'muaf' ? 'yapılmadı, gerekçe: ' : ''}${l.note}`),
    };
  } finally {
    removeWorktree(wt);
  }
}

/**
 * proofmill kalan --repo DIR [--dry]: sorts what the reviews left open against today's code and writes the
 * parts that fix it. With the owner's answer: --kapat ID or --duzelt ID, and --neden "...".
 */
async function cmdLeftover(args: string[]): Promise<void> {
  const { opt } = parse(args, STEP_FLAGS);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'kapat', 'duzelt', 'neden', ...STEP_FLAGS]);
  const id = opt.kapat ?? opt.duzelt;
  if (!opt.repo || (opt.kapat && opt.duzelt) || !!id !== !!opt.neden || (id && 'dry' in opt)) throw new TaskError('usage: proofmill leftovers --repo <dir> [--dry] | --close ID --why "the owner\'s reason" | --fix ID --why "what the owner wants"');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const store = Store.forProject(repo);
  try {
    if (id) {
      const f = leftovers(store, repo).find((x) => x.tag === id);
      if (!f) throw new TaskError(`no open finding ${id}`);
      sortFinding(store, f.id, { move: opt.kapat ? 'leave' : 'fix', why: opt.neden, ...(opt.duzelt ? { how: opt.neden } : {}), sortedAt: headOf(repo), by: OWNER });
    }
    const mine = settingsFor(repo);
    const dispatcher = ownDispatcher(store, repo);
    const go = !('dry' in opt);
    const r = id ? { ok: true, planned: [], lines: [] } : await leftoverStep({ repo, store, dispatcher, go }, { head: headOf(repo), producerFamily: mine.writer === 'sohbet' ? mine.chat : dispatcher.pick('produce_medium').family });
    for (const p of r.planned) console.log(`  ${p.worker}: ~${Math.round(p.expectedInput / 1000)}k giriş (${p.note})`);
    r.lines.forEach((l) => console.log(`  ${l}`));
    const all = leftovers(store, repo);
    leftoverText(all).forEach((l) => console.log(l));
    if (!all.length) console.log('denetimden kalan bulgu yok');
    if (!go) { if (r.planned.length) console.log('dry run: no model called'); return; }
    // Only a test that passes now takes one off the list, so the project's own checks run; no model does.
    const gates = all.some((f) => f.move === 'fix' && f.red) ? loadGates(repo).filter((g) => g.kind === 'test' || g.kind === 'play') : [];
    const runs = new Map(gates.map((g) => [g.name, runGate(repo, g)]));
    const files = spawnSync('git', ['-c', 'core.quotePath=false', 'ls-files'], { cwd: repo, encoding: 'utf8', windowsHide: true }).stdout.split('\n').filter((f) => f && TEST_FILE.test(f));
    const { unfixed } = standing(all, passedNames(repo, gates, runs, files));
    if (unfixed.length) {
      const file = path.join(repo, '.proofmill', 'kalan.json');
      writeFileSync(file, JSON.stringify(leftoverParts(unfixed), null, 2));
      console.log(`düzeltmek için: ekip --repo "${repo}" --parts .proofmill/kalan.json`);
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
    images, measured, earlier, keepIn: home, plan: readIf(path.join(dir, 'docs/proofmill/plan.md')) ?? 'none written', design: readIf(path.join(dir, DESIGN_FILE)),
    agreement: readIf(path.join(dir, AGREEMENT)), producerFamily: settingsFor(home).writer === 'sohbet' ? settingsFor(home).chat : d.pick('produce_medium').family,
  });
}

/**
 * proofmill puan --repo DIR [--yeniden] [--dry]: two models score the finished app (design, technology, code,
 * speed, security, hook, coming back), argue once, and say what lifts every area under 8. After that work
 * the same command scores only what was under 8; --yeniden scores everything again.
 */
async function cmdScore(args: string[]): Promise<void> {
  const { opt } = parse(args, [...STEP_FLAGS, 'yeniden']);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'yeniden', ...STEP_FLAGS]);
  await step(opt.repo, opt, (c) => {
    const dir = path.join(c.repo, PLAY_DIR);
    const shots = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.png') && !/HATA/.test(f)).sort((a, b) => Number(b.startsWith('telefon')) - Number(a.startsWith('telefon')) || a.localeCompare(b)).map((f) => path.join(dir, f)) : [];
    if (!shots.length && existsSync(path.join(c.repo, PLAY_FILE))) throw new TaskError('no screenshots yet; run proofmill play first, so the judges see the real screens');
    const measured = readyNow(c.repo)?.lines;
    if (c.go && !measured) console.log('  not: tam ürün kontrolü bu hâliyle koşmadı; önce `tam` koşarsa puan ölçülene dayanır');
    return rate(c.repo, c.repo, c.store, shots, measured, 'yeniden' in opt ? undefined : readCard(c.repo), c.go);
  });
}

/** proofmill devral --repo DIR [--save]: an app that already exists: what can be checked today, what is missing. No model is called. */
function cmdAdopt(args: string[]): void {
  const { opt } = parse(args, ['save']);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'save']);
  if (!opt.repo) throw new TaskError('usage: proofmill adopt --repo <dir> [--save]');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const a = adopt(repo, { save: 'save' in opt });
  a.lines.forEach((l) => console.log(l));
  a.written.forEach((f) => console.log(`yazıldı: ${f} (commit et)`));
  console.log(a.ready ? 'hazır: `play`, `tam` ve `puan` bugünkü hâlini ölçer; oradan ne yapılacağını seç' : '✗ satırları bitmeden yeni iş başlamaz');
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
    const line = a.url ? `telefonda: ${a.url} (internete açık, şifrenle girilir; bilgisayar uyanık kalmalı)` : a.allow ? `bir kez izin ver: ${a.allow}` : a.error ? `telefon adresi açılamadı: ${a.error}` : '';
    if (line && line !== said) console.log(said = line);
  } });
  console.log(`izleme ekranı: ${p.url} (bu bilgisayar; kapatmak için Ctrl+C)`);
  if (phone && !hasPassword()) console.log('telefon için önce bu sayfada, "Telefon" bölümünde bir şifre belirle; adres ondan sonra açılır');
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

/** proofmill tam --repo DIR: is it a finished product? Tests, rules, the robot in every size and state, and what a store asks for. No model is called. */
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
 * proofmill yonler --repo DIR: opens every docs/proofmill/yonler/*.html, one real screen per design
 * direction, on a phone and takes its picture. No model is called.
 */
async function cmdDirections(args: string[]): Promise<void> {
  const { opt } = parse(args);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo']);
  if (!opt.repo) throw new TaskError('usage: proofmill directions --repo <dir>');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const dir = 'docs/proofmill/yonler';
  const pages = existsSync(path.join(repo, dir)) ? readdirSync(path.join(repo, dir)).filter((f) => f.endsWith('.html')).sort() : [];
  if (pages.length < 2) throw new TaskError(`${dir} holds ${pages.length} screen(s); write one .html per direction, three in all`);
  const r = await play(repo, { bot: false, config: { static: dir, open: `/${pages[0]}`, words: { max: 45 }, flows: pages.map((f) => ({ name: f.replace(/\.html$/, ''), steps: [{ open: `/${f}` }, { wait: 900 }, { shot: 'ekran' }] })) } });
  for (const p of r.problems) console.log(`✗ ${p}`);
  for (const s of r.shots.filter((f) => /telefon-.*-ekran\.png$/.test(f))) console.log(`resim: ${s}`);
  if (!r.ok) process.exitCode = 1;
}

/** proofmill doctor: can each account start and write a file? No model is called. */
/** --izin: Windows may show its administrator window for the codex sandbox. */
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
  if (gone.size) console.log(`artık listede olmayan model: ${[...gone].join(', ')}; yeniden kur: ${SETUP}`);
  if (!own) console.log(`kurulum yapılmamış: ${SETUP}`);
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
  for (const f of ['package.json', 'index.html', 'docs/proofmill/plan.md', 'docs/proofmill/anlasma.md']) {
    const file = path.join(dir, f);
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('{{name}}', name).replaceAll('{{title}}', title));
  }
  for (const a of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', 'Start from the proofmill web template']]) {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new TaskError(`git ${a[0]} failed: ${r.stderr.trim()}`);
  }
  console.log(`created ${dir}\nnext: npm install there and commit package-lock.json, then proofmill gates --repo "${dir}" --check`);
}

/** proofmill kontrol --repo DIR [--base REF]: checks a small change against the state before it and pairs the screens. No model is called. */
async function cmdCheck(args: string[]): Promise<void> {
  const { opt } = parse(args);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'base']);
  if (!opt.repo) throw new TaskError('usage: proofmill check --repo <dir> [--base REF]');
  const repo = path.resolve(opt.repo);
  assertAllowedProject(repo);
  const r = await smallCheck(repo, { since: opt.base, say: (l) => console.log(`… ${l}`) });
  console.log(`${r.files.length} dosya değişti: ${r.files.slice(0, 8).join(', ')}${r.files.length > 8 ? ' …' : ''}`);
  for (const g of r.gates) console.log(`${g.ok ? '✓' : '✗'} ${g.name}: ${g.note.split('\n')[0]}`);
  if (r.page) {
    console.log(`görüntü: ${r.changed.length} değişti, ${r.added.length} yeni, ${r.gone.length} kayboldu, ${r.same} aynı${r.changed.length ? `\n  bak: ${[...r.changed, ...r.added].join(', ')}` : ''}`);
    console.log(`yan yana: ${r.page}`);
  } else console.log('robot akışı yok; ekranlar karşılaştırılmadı');
  console.log(r.ok ? 'bozulan deneme yok' : 'bu değişiklik bir şeyi bozdu; düzelt ya da geri al');
  if (!r.ok) process.exitCode = 1;
}

/**
 * proofmill uret --repo DIR --kind gorsel|metin (--out FILE "request" | --list FILE) [--ref a.png,b.png] [--dry]:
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
    if (opt.kind === 'metin' && (!own || own === 'sohbet')) throw new TaskError('the texts are the chat\'s job here; write them yourself, or choose a model: modeller --repo <dir> --save "metin=claude"');
    if (opt.kind === 'gorsel' && (own === 'sohbet' || own === 'yok')) throw new TaskError(own === 'yok' ? 'drawing is switched off for this project' : 'pictures are the chat\'s job here: use your own tool');
    return makeStep(c, opt.kind as 'gorsel' | 'metin', items, { plan: readIf(path.join(c.repo, 'docs/proofmill/plan.md')), design: readIf(path.join(c.repo, DESIGN_FILE)), refs: opt.ref?.split(',').map((f) => path.resolve(f.trim())) }).catch((e: Error) => { throw e instanceof PolicyError ? e : new TaskError(e.message); });
  });
}

/** proofmill modeller --repo DIR [--save] ["gorsel=gpt metin=claude kritik=claude:opus ..."]: the models of this project. */
async function cmdModels(args: string[]): Promise<void> {
  const { opt, words } = parse(args, ['save']);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'save']);
  if (!opt.repo) throw new TaskError('usage: proofmill models --repo <dir> [--save] ["image=gpt text=claude critical=claude:opus backup=gemini ceiling=sonnet:medium ban=opus"]');
  const repo = path.resolve(opt.repo);
  if (!existsSync(repo)) throw new TaskError(`${repo} does not exist`);
  assertAllowedProject(repo);
  await projectModels(repo, { words, save: 'save' in opt });
  const n = readNeeds(repo);
  if (n) console.log(`\nBu projede gerekmeyen işler: ${n.jobs.filter((j) => !j.needed).map((j) => JOB_NAMES[j.id]).join(', ') || 'yok'}`);
}

/**
 * proofmill ihtiyac --repo DIR ["what is wanted"] [--ek] [--dry]: two models list what this work needs and
 * what it will be judged by. Without words it shows the list. --set FILE takes a changed list; --approved
 * makes the draft count, after the owner's yes.
 */
async function cmdNeeds(args: string[]): Promise<void> {
  const { opt, words } = parse(args, [...STEP_FLAGS, 'ek', 'approved']);
  for (const k of Object.keys(opt)) known(`--${k}`, ['repo', 'ek', 'set', 'approved', ...STEP_FLAGS]);
  if (!opt.repo || [!!words, !!opt.set, 'approved' in opt].filter(Boolean).length > 1) throw new TaskError('usage: proofmill needs --repo <dir> [--feature] [--dry] "what is wanted" | --set FILE | --approved');
  const repo = path.resolve(opt.repo);
  if (!existsSync(repo)) throw new TaskError(`${repo} does not exist`);
  assertAllowedProject(repo);
  if (words) {
    await step(opt.repo, opt, (c) => needsStep(c, words, { feature: 'ek' in opt, agreement: readIf(path.join(repo, AGREEMENT)), map: 'ek' in opt ? buildRepoMap({ cwd: repo, maxTokens: 2_000 }).text : undefined }));
    if (!('dry' in opt)) console.log(`\nkullanıcıya göster; "tamam" derse: ihtiyac --repo "${repo}" --approved. Değiştirmek isterse panelden ya da --set ile.`);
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
    console.log('\ntaslak; kullanıcı "tamam" deyince --approved');
    return;
  }
  const draft = readDraft(repo);
  if ('approved' in opt) {
    if (!draft) throw new TaskError('there is no draft to approve; make one first: needs --repo <dir> "what is wanted"');
    approve(repo, draft);
    console.log('liste onaylandı; iş buna göre yapılır ve puanlanır');
    return;
  }
  const n = readNeeds(repo);
  if (n) needsLines(n).forEach((l) => console.log(l));
  if (draft) { console.log(`${n ? '\n' : ''}Onay bekleyen taslak`); needsLines(draft).forEach((l) => console.log(l)); }
  if (!n && !draft) console.log('liste yok; puan herkese aynı 7 başlıktan verilir. Çıkarmak için: ihtiyac --repo <dir> "ne isteniyor"');
}

/** Said before work starts, while the list can still be made. */
const needsNote = (repo: string): string => (readNeeds(repo) ? 'kriterler: kullanıcının onayladığı liste' : `! bu iş için onaylı kriter yok${readDraft(repo) ? ' (taslak onay bekliyor)' : ''}; puan herkese aynı 7 başlıktan verilir`);

const [cmd, ...rest] = firstNames(process.argv.slice(2));
try {
const named = rest[rest.indexOf('--repo') + 1];
if (rest.includes('--repo') && named) note(named); // so the page shows it
switch (cmd) {
  case 'setup': process.exitCode = await cmdSetup(rest); break;
  case 'modeller': await cmdModels(rest); break;
  case 'ihtiyac': await cmdNeeds(rest); break;
  case 'kontrol': await cmdCheck(rest); break;
  case 'uret': await cmdMake(rest); break;
  case 'ekip': await cmdTeam(rest); break;
  case 'skills': await cmdSkills(rest[0]); break;
  case 'review': await cmdReview(rest); break;
  case 'run': await cmdRun(rest); break;
  case 'status': cmdStatus(); break;
  case 'doctor': await cmdDoctor(rest.includes('--izin')); break;
  case 'new': cmdNew(rest); break;
  case 'idea': await cmdIdea(rest); break;
  case 'research': await cmdResearch(rest); break;
  case 'trend': await cmdTrend(rest); break;
  case 'plan-check': await cmdPlanCheck(rest); break;
  case 'devam': await cmdResume(rest); break;
  case 'kurallar': cmdRules(rest); break;
  case 'deliver': cmdDeliver(rest); break;
  case 'github': cmdGithub(rest); break;
  case 'done': cmdDone(rest); break;
  case 'tam': await cmdReady(rest); break;
  case 'yonler': await cmdDirections(rest); break;
  case 'gece': await cmdNight(rest); break;
  case 'kalan': await cmdLeftover(rest); break;
  case 'puan': await cmdScore(rest); break;
  case 'devral': cmdAdopt(rest); break;
  case 'panel': await cmdPanel(rest); break;
  case 'play': await cmdPlay(rest); break;
  case 'look': await cmdLook(rest); break;
  case 'gates': cmdGates(rest); break;
  case 'tasks': cmdTasks(rest); break;
  case 'limit': cmdLimit(rest); break;
  default:
    console.log('usage: proofmill <setup | status | doctor | new DIR --title NAME | idea | research | plan-check | play | look (each with --repo DIR) | needs --repo DIR | models --repo DIR | make --repo DIR --kind <image|text> | check --repo DIR | gates --repo DIR | tasks --repo DIR | limit --repo DIR | continue --repo DIR | rules --repo DIR | leftovers --repo DIR | github --repo DIR | deliver --repo DIR | team --repo DIR | done --repo DIR --task N "report" | skills [sync] | review | run <quick|feature|debug> ...>');
    process.exitCode = cmd ? 1 : 0;
}
} catch (e) {
  // Refusals (blocked project, bad input) are messages for the owner, not stack traces.
  if (e instanceof TaskError || e instanceof PolicyError || e instanceof SettingsError || e instanceof NeedsError) {
    console.log(`refused: ${e.message}`);
    process.exitCode = 2;
  } else throw e;
}
