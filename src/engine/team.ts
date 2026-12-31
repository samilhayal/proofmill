// `proofmill team`: independent parts of one plan at the same time, each by its own worker in its own
// copy. A part gets every check a single task gets. A finished part joins the team branch, and the
// checks run again there: two parts that each work can still break together. The owner's branch is
// never touched; what cannot join is left on its own branch for the chat.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { baselineOf, compareOtherGate, compareToBaseline } from '../gates/baseline.ts';
import { COMPUTER } from '../gates/fault.ts';
import { loadGates, runGate, type Gate, type GateResult } from '../gates/gates.ts';
import { mergeFlows } from '../play/flows.ts';
import { PLAY_FILE } from '../play/play.ts';
import type { Risk, Store } from '../store/db.ts';
import { TEST_FILE } from '../review/scans.ts';
import { ensureNoPushHooks, linkNodeModules, openTaskWorktree, removeWorktree, resolveCommit, worktreesDir } from '../worktree/worktree.ts';
import { beat, checkpointOf, claimCheckpoint, dropCheckpoint, openCheckpoint, saveCheckpoint, type TeamCheckpoint } from './checkpoint.ts';
import type { Dispatcher } from './dispatch.ts';
import { passedNames, RULE_ID, rulesIn, rulesWithoutTest, type PlanRule } from './rules.ts';
import { makeGit, publishBranch } from './task-run.ts';
import { assertAllowedProject, resumeTask, runTask } from './task.ts';
import { TaskError, type Mode, type TaskOptions, type TaskReport } from './task-types.ts';
import { shown } from '../words.ts';

export interface Part {
  id: string;
  /** What to build, complete on its own: the worker sees nothing else of the plan. */
  request: string;
  mode?: Mode;
  risk?: Risk;
  size?: 'S' | 'M' | 'L';
  ui?: boolean;
  /** Parts that must have joined first. */
  after?: string[];
  /** Files or folders it will change. Two parts that name the same one never run at the same time. */
  files?: string[];
  /** Numbers of the plan's rules it must meet. */
  rules?: string[];
}

/** One spelling per path; empty for the whole project or a place outside it, which no part may claim. */
const place = (f: string) => {
  const p = path.posix.normalize(f.replace(/\\/g, '/')).replace(/\/+$/, '');
  return p === '.' || p === '..' || p.startsWith('../') ? '' : p;
};

/** Whether two parts named the same file, or one a folder that holds the other's. */
export function clash(a: Part, b: Part): boolean {
  return (a.files ?? []).map(place).some((x) => (b.files ?? []).map(place).some((y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)));
}

/** Everything that waits for part `id`, directly or through another part, in the order of the list. */
export function heldBy(parts: Part[], id: string): string[] {
  const held = new Set([id]);
  for (let n = 0; n !== held.size;) {
    n = held.size;
    for (const p of parts) if (p.after?.some((a) => held.has(a))) held.add(p.id);
  }
  return parts.filter((p) => p.id !== id && held.has(p.id)).map((p) => p.id);
}

/** Said before anything is paid for: the parts that would stop half of the others or more. */
export function chainWarnings(parts: Part[]): string[] {
  const lines = parts.map((p) => ({ id: p.id, held: heldBy(parts, p.id) })).filter((x) => x.held.length >= 2 && x.held.length * 2 >= parts.length - 1)
    .map((x) => `! if ${x.id} gets stuck, ${x.held.length} part(s) do not start: ${x.held.join(', ')}`);
  return lines.length ? [...lines, '  "after" is not needed for the order, the order of the list is kept. Leave it only on a part that cannot be written without the code of the other.'] : [];
}

/** The parts that really stopped, each with what waits for it; a part that never started is not one. */
export function stuckParts(parts: Part[], results: PartResult[]): { part: PartResult; held: string[] }[] {
  const idle = new Set(results.filter((r) => r.state === 'baslamadi').map((r) => r.id));
  return results.filter((r) => !r.ok && !idle.has(r.id)).map((part) => ({ part, held: heldBy(parts, part.id).filter((id) => idle.has(id)) }));
}

export interface PartResult {
  id: string;
  ok: boolean;
  state: string;
  note: string;
  branch?: string;
  task?: TaskReport;
}

const MAX_PARTS = 20;

/** Reads the list of parts; a wrong list is refused before anything is paid for. */
export function readParts(json: string): Part[] {
  let list: Part[];
  try {
    list = JSON.parse(json) as Part[];
  } catch (e) {
    throw new TaskError(`the parts file is not JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(list) || !list.length || list.length > MAX_PARTS) throw new TaskError(`the parts file must be a list of 1 to ${MAX_PARTS} parts`);
  const ids = new Set<string>();
  for (const p of list) {
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(p?.id ?? '')) throw new TaskError(`bad part id ${JSON.stringify(p?.id)}: small letters, digits and "-"`);
    if (ids.has(p.id)) throw new TaskError(`part "${p.id}" is there twice`);
    ids.add(p.id);
    if (typeof p.request !== 'string' || !p.request.trim()) throw new TaskError(`part "${p.id}" has no request`);
    if (p.mode && !['quick', 'feature', 'debug'].includes(p.mode)) throw new TaskError(`part "${p.id}": mode must be quick, feature or debug`);
    if (p.risk && !['low', 'medium', 'high'].includes(p.risk)) throw new TaskError(`part "${p.id}": risk must be low, medium or high`);
    if (p.size && !['S', 'M', 'L'].includes(p.size)) throw new TaskError(`part "${p.id}": size must be S, M or L`);
    if (p.after !== undefined && !Array.isArray(p.after)) throw new TaskError(`part "${p.id}": after must be a list of ids`);
    if (p.files !== undefined && !(Array.isArray(p.files) && p.files.every((f) => typeof f === 'string' && place(f)))) throw new TaskError(`part "${p.id}": files must be a list of paths`);
    if (p.rules !== undefined && !(Array.isArray(p.rules) && p.rules.every((r) => typeof r === 'string' && RULE_ID.test(r)))) throw new TaskError(`part "${p.id}": rules must be a list such as ["K1", "K2"]`);
  }
  for (const p of list) for (const a of p.after ?? []) if (!ids.has(a)) throw new TaskError(`part "${p.id}" waits for "${a}", which is not in the list`);
  const placed = new Set<string>();
  while (placed.size < list.length) {
    const next = list.filter((p) => !placed.has(p.id) && (p.after ?? []).every((a) => placed.has(a)));
    if (!next.length) throw new TaskError(`parts wait for each other in a circle: ${list.filter((p) => !placed.has(p.id)).map((p) => p.id).join(', ')}`);
    next.forEach((p) => placed.add(p.id));
  }
  return list;
}

export interface TeamOptions {
  repo: string;
  base: string;
  parts: Part[];
  /** Only these; what they wait for outside the list is taken as already in `base`. */
  only?: string[];
  parallel: number;
  dispatcher: Dispatcher;
  store: Store;
  gates?: Gate[];
  fetch?: TaskOptions['fetch'];
  say?: (line: string) => void;
  /** After a part has joined and every check passed on the result. */
  onJoined?: (branch: string, commit: string, base: string) => void;
}

export interface TeamReport {
  runId: number;
  /** A limit stopped some of it: it can go on later from where it is. */
  paused: boolean;
  ok: boolean;
  parts: PartResult[];
  /** What has to be settled, and which parts wait for it. */
  stuck: { part: PartResult; held: string[] }[];
  branch?: string;
  /** Rules of the plan no passing test carries on the joined branch: the app is not done while there are any. */
  untested: string[];
  file: string;
}

export async function runTeam(o: TeamOptions): Promise<TeamReport> {
  assertAllowedProject(o.repo);
  if (!(o.parallel >= 1)) throw new TaskError('at least one worker is needed');
  for (const id of o.only ?? []) if (!o.parts.some((p) => p.id === id)) throw new TaskError(`no part "${id}" in the list`);
  const parts = o.only ? o.parts.filter((p) => o.only!.includes(p.id)) : o.parts;
  const runId = o.store.createRun({ mode: 'team', title: parts.map((p) => p.id).join(', ').slice(0, 80), budgetCalls: 0 });
  const cp: TeamCheckpoint = { base: resolveCommit(o.repo, o.base), tree: `team-${runId}`, parts: o.parts, only: o.only, parallel: o.parallel, tasks: {}, done: [], passed: {} };
  openCheckpoint(o.store, 'ekip', runId, cp);
  return work(o, runId, cp);
}

/** Goes on with a team that was cut off: parts that passed stay, unfinished ones continue from their last stage. */
export async function resumeTeam(o: Pick<TeamOptions, 'onJoined' | 'repo' | 'dispatcher' | 'store' | 'gates' | 'fetch' | 'say'> & { runId: number }): Promise<TeamReport> {
  assertAllowedProject(o.repo);
  const cp = claimCheckpoint(o.store, 'ekip', o.runId);
  const left = path.join(worktreesDir(o.repo), cp.tree);
  if (existsSync(left)) {
    try {
      removeWorktree({ dir: left, base: cp.base, repo: o.repo }); // joining is repeated from the branch
    } catch {
      /* still in use by a program of the old run: it stays, this run has its own */
    }
  }
  cp.tree = `team-${o.runId}-${Date.now().toString(36)}`;
  // A part that a limit stopped, and those that waited for it, get their turn again.
  const again = (r: PartResult) => !r.ok && (r.state === 'baslamadi' || r.state === 'bilgisayar' || (cp.tasks[r.id] !== undefined && !!checkpointOf(o.store, 'task', cp.tasks[r.id])));
  cp.done = cp.done.filter((r) => !again(r));
  saveCheckpoint(o.store, 'ekip', o.runId, cp);
  return work({ ...o, base: cp.base, parts: cp.parts, only: cp.only, parallel: cp.parallel }, o.runId, cp);
}

async function work(o: TeamOptions, runId: number, cp: TeamCheckpoint): Promise<TeamReport> {
  const say = o.say ?? console.log;
  const parts = o.only ? o.parts.filter((p) => o.only!.includes(p.id)) : o.parts;
  // A team that began under the first name of the branch goes on there.
  const first = `proofmill/ekip-${runId}`;
  const branch = makeGit(ensureNoPushHooks(o.repo))(o.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${first}`], [0, 1]).out.trim() ? first : `proofmill/team-${runId}`;
  const save = () => {
    if (!saveCheckpoint(o.store, 'ekip', runId, cp)) throw new TaskError('this team was taken over by another run');
  };
  // The commit that passed, not whatever the branch points at now.
  const wt = openTaskWorktree(o.repo, { name: cp.tree, base: cp.head ?? cp.base });
  const still = beat(o.store, 'ekip', runId);
  try {
    linkNodeModules(wt);
    const git = makeGit(ensureNoPushHooks(o.repo));
    let tip = git(o.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], [0, 1]).out.trim();
    // Joining moves the branch; commits somebody else put on it would be lost.
    if (tip && (!cp.head || git(o.repo, ['merge-base', '--is-ancestor', tip, cp.head], [0, 1]).status === 1)) throw new TaskError(`${branch} was changed after the team stopped; start a new one from it: team --base ${branch} --only ...`);
    if (cp.head && tip !== cp.head) {
      if (!publishBranch(git, o.repo, branch, cp.head, tip)) throw new TaskError(`${branch} is checked out somewhere; switch that copy to another branch, then go on`);
      tip = cp.head;
    }
    const gates = () => o.gates ?? loadGates(wt.dir);
    let runs = new Map<string, GateResult>(gates().map((g) => [g.name, runGate(wt.dir, g)]));
    let head = wt.base;
    const done = new Map<string, PartResult>(cp.done.map((r) => [r.id, r]));

    /** Joins a finished part and runs every check on the result. Synchronous: one part at a time. */
    const join = (p: Part, task: TaskReport): PartResult => {
      const back = (state: string, note: string): PartResult => {
        git(wt.dir, ['reset', '--hard', '-q', head]);
        return { id: p.id, ok: false, state, note, branch: task.branch, task };
      };
      git(wt.dir, ['reset', '--hard', '-q', head]); // whatever a check left behind
      if (git(wt.dir, ['merge', '--no-ff', '-q', '-m', `proofmill: ${p.id}`, task.commit!], [0, 1]).status === 1) {
        const open = git(wt.dir, ['diff', '--name-only', '--diff-filter=U']).out.split('\n').filter(Boolean);
        // Every screen part adds its robot flows at the end of one file; that is no real conflict.
        const flows = open.length === 1 && open[0] === PLAY_FILE ? mergeFlows(...([1, 2, 3].map((n) => git(wt.dir, ['show', `:${n}:${PLAY_FILE}`], [0, 128]).out) as [string, string, string])) : undefined;
        if (!flows) return back('cakisti', `same lines as an earlier part: ${open.join(', ') || 'merge refused'}`);
        writeFileSync(path.join(wt.dir, PLAY_FILE), flows);
        git(wt.dir, ['add', PLAY_FILE]);
        git(wt.dir, ['commit', '-q', '--no-edit']);
      }
      const now = new Map<string, GateResult>();
      const broken: string[] = [];
      const sick: { g: Gate; fault: string }[] = [];
      for (const g of gates()) {
        let r = runGate(wt.dir, g);
        if (r.fault) r = runGate(wt.dir, g);
        now.set(g.name, r);
        const was = runs.get(g.name);
        const v = g.kind === 'test' && was ? compareToBaseline(baselineOf(was), r) : compareOtherGate(was, r);
        if (v.blocking) broken.push(`${g.name}: ${v.reason}`);
        if (v.blocking && r.fault && was && !was.fault) sick.push({ g, fault: r.fault });
      }
      if (broken.length && sick.length === broken.length) {
        // The joined code from before this part passed these checks; if all fail the same way now, no part is at fault.
        git(wt.dir, ['reset', '--hard', '-q', head]);
        if (sick.every((s) => runGate(wt.dir, s.g).fault === s.fault)) return back('bilgisayar', `${COMPUTER}: ${sick.map((s) => `${s.g.name}: ${s.fault}`).join('; ')}`);
      }
      if (broken.length) return back('birlikte-bozuk', `works alone, breaks with the earlier parts: ${broken.join('; ')}`);
      git(wt.dir, ['reset', '--hard', '-q', 'HEAD']);
      const joined = git(wt.dir, ['rev-parse', 'HEAD']).out.trim();
      const before = cp.head;
      cp.head = joined;
      save(); // before the branch moves: after a cut it may lag behind this, never be ahead
      if (!publishBranch(git, o.repo, branch, joined, tip)) {
        cp.head = before;
        save();
        return back('dal-degisti', `${branch} was changed or checked out while the team worked; it was left alone`);
      }
      tip = joined;
      runs = now;
      head = joined;
      o.onJoined?.(branch, joined, cp.base);
      return { id: p.id, ok: true, state: 'birlesti', note: 'joined; all checks pass together', branch: task.branch, task };
    };

    const others = (p: Part) =>
      parts.filter((x) => x !== p && !done.get(x.id)?.ok).map((x) => `- ${x.id}: ${x.request.split('\n')[0].slice(0, 160)}${x.files?.length ? ` (${x.files.join(', ')})` : ''}`).join('\n');

    const decided = () => [...done.values()].filter((r) => r.ok && r.task?.decisions?.length).flatMap((r) => r.task!.decisions!.map((d) => `- ${r.id}: ${d}`)).join('\n');

    /** What an earlier, cut run of this team left of a part; undefined when it has to start anew. */
    const goOn = async (p: Part): Promise<TaskReport | undefined> => {
      const id = cp.tasks[p.id];
      if (id === undefined) return undefined;
      if (cp.passed[p.id]) {
        dropCheckpoint(o.store, 'task', id); // cut between the two
        return cp.passed[p.id];
      }
      if (checkpointOf(o.store, 'task', id)) return resumeTask({ repo: o.repo, taskId: id, dispatcher: o.dispatcher, store: o.store, gates: o.gates, fetch: o.fetch, onDone: passed(p) });
      return undefined;
    };

    const passed = (p: Part) => (task: TaskReport) => { cp.passed[p.id] = structuredClone(task); save(); };

    const build = async (p: Part): Promise<PartResult> => {
      try {
        const task = (await goOn(p)) ?? await runTask({ repo: o.repo, base: head, mode: p.mode ?? 'feature', risk: p.risk, size: p.size, ui: p.ui, request: p.request, alongside: others(p), earlier: decided(), rules: p.rules, onTask: (id) => { cp.tasks[p.id] = id; save(); }, onDone: passed(p), dispatcher: o.dispatcher, store: o.store, gates: o.gates, fetch: o.fetch });
        if (task.status === 'tamamlandi' && task.commit) return join(p, task);
        const why = task.asks[0] ?? task.steps.findLast((s) => !s.ok)?.note.split('\n')[0] ?? 'nothing was changed';
        return { id: p.id, ok: false, state: task.replan ? 'plana-dondu' : task.status, note: task.replan ? `${task.replan.where}: ${task.replan.problem} → ${task.replan.suggestion}` : why, branch: task.branch, task };
      } catch (e) {
        return { id: p.id, ok: false, state: 'basarisiz', note: (e as Error).message };
      }
    };

    const running = new Map<string, Promise<void>>();
    const settle = (r: PartResult) => {
      done.set(r.id, r);
      cp.done = [...done.values()];
      save();
      say(`${r.ok ? '✓' : '✗'} ${r.id}: ${shown(r.state)} — ${r.note} (${done.size}/${parts.length})`);
    };
    let waiting = parts.filter((p) => !done.has(p.id));
    chainWarnings(waiting).forEach((l) => say(l));
    while (waiting.length || running.size) {
      for (const p of waiting) {
        const after = (p.after ?? []).filter((a) => parts.some((x) => x.id === a));
        const missing = after.find((a) => done.get(a)?.ok === false);
        if (missing) settle({ id: p.id, ok: false, state: 'baslamadi', note: `waits for "${missing}", which did not join` });
        else if (running.size < o.parallel && after.every((a) => done.has(a)) && !parts.some((x) => running.has(x.id) && clash(p, x))) {
          say(`… ${p.id}: started`);
          running.set(p.id, build(p).then((r) => { running.delete(p.id); settle(r); }));
        }
      }
      waiting = waiting.filter((p) => !done.has(p.id) && !running.has(p.id));
      if (running.size) await Promise.race(running.values());
    }

    const results = parts.map((p) => done.get(p.id)!);
    const joined = head !== cp.base;
    // Rules that belong to parts nobody asked for now are not missed yet.
    const later = new Set(o.parts.filter((p) => !parts.includes(p)).flatMap((p) => p.rules ?? []));
    const files = git(wt.dir, ['ls-files']).out.split('\n').filter((f) => f && TEST_FILE.test(f));
    const untested = rulesWithoutTest(rulesIn(wt.dir).filter((r) => !later.has(r.id)), passedNames(wt.dir, gates(), runs, files));
    const paused = results.some((r) => r.state === 'bilgisayar' || (!r.ok && cp.tasks[r.id] !== undefined && !!checkpointOf(o.store, 'task', cp.tasks[r.id])));
    const ok = results.every((r) => r.ok) && !untested.length;
    if (ok && joined) {
      const order: Risk[] = ['low', 'medium', 'high'];
      o.store.markVerified('ekip', runId, head, cp.base, order[Math.max(0, ...results.map((r) => order.indexOf(r.task?.risk ?? 'high')))]);
    }
    const stuck = stuckParts(parts, results);
    const file = writeTeamReport(o.repo, runId, results, stuck, untested, paused, joined ? branch : undefined);
    if (paused) saveCheckpoint(o.store, 'ekip', runId, cp, { release: true });
    else dropCheckpoint(o.store, 'ekip', runId, { own: true });
    return { runId, paused, ok, parts: results, stuck, untested: untested.map((r) => r.id), ...(joined ? { branch } : {}), file };
  } finally {
    still();
    removeWorktree(wt);
  }
}

function writeTeamReport(repo: string, id: number, parts: PartResult[], stuck: TeamReport['stuck'], untested: PlanRule[], paused: boolean, branch?: string): string {
  const spend = parts.flatMap((p) => p.task?.spend ?? []);
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  const sum = (f: 'input' | 'cached' | 'output') => spend.reduce((n, s) => n + s[f], 0);
  const left = parts.filter((p) => !p.ok);
  const decisions = parts.flatMap((p) => (p.task?.decisions ?? []).map((d) => `- ${p.id}: ${d}`));
  const dir = path.join(repo, '.proofmill', 'reports');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `team-${id}.md`);
  writeFileSync(file, `${[
    `# Team ${id} — ${parts.length - left.length}/${parts.length} parts joined`,
    '',
    branch ? `Branch: \`${branch}\`` : 'No part joined.',
    '',
    ...parts.map((p) => `- ${p.ok ? '✓' : '✗'} ${p.id}: ${shown(p.state)} — ${p.note}${p.branch ? ` · branch \`${p.branch}\`` : ''}${p.task?.reportFile ? ` · report ${path.basename(p.task.reportFile)}` : ''}`),
    ...(stuck.length ? ['', '## Waiting for a decision: all asked at once', ...stuck.map(({ part, held }) => `- ${part.id}: ${part.note}${held.length ? ` · waiting for it: ${held.join(', ')}` : ' · holds up no other part'}`)] : []),
    ...(untested.length ? ['', '## Rules without a test: the work does not count as finished', ...untested.map((r) => `- ${r.id}: ${r.text}`)] : []),
    ...(decisions.length ? ['', '## Decisions the writers made (add them to docs/proofmill/decisions.md if they fit)', ...decisions] : []),
    '',
    `Spent: ${k(sum('input') - sum('cached'))} new input, ${k(sum('cached'))} from cache, ${k(sum('output'))} output`,
    ...(paused ? ['', `Stopped by a limit or the computer: continue --repo "${repo}" --team ${id}`] : []),
    ...(left.length ? ['', `Once the rest is corrected: team --repo "${repo}" --base ${branch ?? 'HEAD'} --only ${left.map((p) => p.id).join(',')}`] : []),
  ].join('\n')}\n`);
  return file;
}
