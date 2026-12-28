// `proofmill ekip`: independent parts of one plan at the same time, each by its own worker in its own
// copy. A part gets every check a single task gets. A finished part joins the team branch, and the
// checks run again there: two parts that each work can still break together. The owner's branch is
// never touched; what cannot join is left on its own branch for the chat.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { baselineOf, compareOtherGate, compareToBaseline } from '../gates/baseline.ts';
import { loadGates, runGate, type Gate, type GateResult } from '../gates/gates.ts';
import { mergeFlows } from '../play/flows.ts';
import { PLAY_FILE } from '../play/play.ts';
import type { Risk, Store } from '../store/db.ts';
import { ensureNoPushHooks, linkNodeModules, openTaskWorktree, removeWorktree } from '../worktree/worktree.ts';
import type { Dispatcher } from './dispatch.ts';
import { makeGit } from './task-run.ts';
import { assertAllowedProject, runTask } from './task.ts';
import { TaskError, type Mode, type TaskOptions, type TaskReport } from './task-types.ts';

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
}

export interface TeamReport {
  ok: boolean;
  parts: PartResult[];
  branch?: string;
  file: string;
}

export async function runTeam(o: TeamOptions): Promise<TeamReport> {
  assertAllowedProject(o.repo);
  if (!(o.parallel >= 1)) throw new TaskError('at least one worker is needed');
  const say = o.say ?? console.log;
  for (const id of o.only ?? []) if (!o.parts.some((p) => p.id === id)) throw new TaskError(`no part "${id}" in the list`);
  const parts = o.only ? o.parts.filter((p) => o.only!.includes(p.id)) : o.parts;
  const runId = o.store.createRun({ mode: 'ekip', title: parts.map((p) => p.id).join(', ').slice(0, 80), budgetCalls: 0 });
  const branch = `proofmill/ekip-${runId}`;
  const wt = openTaskWorktree(o.repo, { name: `ekip-${runId}`, base: o.base });
  try {
    linkNodeModules(wt);
    const git = makeGit(ensureNoPushHooks(o.repo));
    const gates = () => o.gates ?? loadGates(wt.dir);
    let runs = new Map<string, GateResult>(gates().map((g) => [g.name, runGate(wt.dir, g)]));
    let head = wt.base;
    const done = new Map<string, PartResult>();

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
      for (const g of gates()) {
        const r = runGate(wt.dir, g);
        now.set(g.name, r);
        const was = runs.get(g.name);
        const v = g.kind === 'test' && was ? compareToBaseline(baselineOf(was), r) : compareOtherGate(was, r);
        if (v.blocking) broken.push(`${g.name}: ${v.reason}`);
      }
      if (broken.length) return back('birlikte-bozuk', `works alone, breaks with the earlier parts: ${broken.join('; ')}`);
      git(wt.dir, ['reset', '--hard', '-q', 'HEAD']);
      const joined = git(wt.dir, ['rev-parse', 'HEAD']).out.trim();
      git(wt.dir, ['branch', '-f', branch, joined]); // first: if it fails, later parts must not build on this one
      runs = now;
      head = joined;
      return { id: p.id, ok: true, state: 'birlesti', note: 'joined; all checks pass together', branch: task.branch, task };
    };

    const others = (p: Part) =>
      parts.filter((x) => x !== p && !done.get(x.id)?.ok).map((x) => `- ${x.id}: ${x.request.split('\n')[0].slice(0, 160)}${x.files?.length ? ` (${x.files.join(', ')})` : ''}`).join('\n');

    const work = async (p: Part): Promise<PartResult> => {
      try {
        const task = await runTask({ repo: o.repo, base: head, mode: p.mode ?? 'feature', risk: p.risk, size: p.size, ui: p.ui, request: p.request, alongside: others(p), dispatcher: o.dispatcher, store: o.store, gates: o.gates, fetch: o.fetch });
        if (task.status === 'tamamlandi' && task.commit) return join(p, task);
        const why = task.asks[0] ?? task.steps.findLast((s) => !s.ok)?.note.split('\n')[0] ?? 'nothing was changed';
        return { id: p.id, ok: false, state: task.status, note: why, branch: task.branch, task };
      } catch (e) {
        return { id: p.id, ok: false, state: 'basarisiz', note: (e as Error).message };
      }
    };

    const running = new Map<string, Promise<void>>();
    const settle = (r: PartResult) => {
      done.set(r.id, r);
      say(`${r.ok ? '✓' : '✗'} ${r.id}: ${r.state} — ${r.note} (${done.size}/${parts.length})`);
    };
    let waiting = [...parts];
    while (waiting.length || running.size) {
      for (const p of waiting) {
        const after = (p.after ?? []).filter((a) => parts.some((x) => x.id === a));
        const missing = after.find((a) => done.get(a)?.ok === false);
        if (missing) settle({ id: p.id, ok: false, state: 'baslamadi', note: `waits for "${missing}", which did not join` });
        else if (running.size < o.parallel && after.every((a) => done.has(a)) && !parts.some((x) => running.has(x.id) && clash(p, x))) {
          say(`… ${p.id}: başladı`);
          running.set(p.id, work(p).then((r) => { running.delete(p.id); settle(r); }));
        }
      }
      waiting = waiting.filter((p) => !done.has(p.id) && !running.has(p.id));
      if (running.size) await Promise.race(running.values());
    }

    const results = parts.map((p) => done.get(p.id)!);
    const joined = head !== wt.base;
    return { ok: results.every((r) => r.ok), parts: results, ...(joined ? { branch } : {}), file: writeTeamReport(o.repo, runId, results, joined ? branch : undefined) };
  } finally {
    removeWorktree(wt);
  }
}

function writeTeamReport(repo: string, id: number, parts: PartResult[], branch?: string): string {
  const spend = parts.flatMap((p) => p.task?.spend ?? []);
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  const sum = (f: 'input' | 'cached' | 'output') => spend.reduce((n, s) => n + s[f], 0);
  const left = parts.filter((p) => !p.ok);
  const dir = path.join(repo, '.proofmill', 'reports');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `ekip-${id}.md`);
  writeFileSync(file, `${[
    `# Ekip ${id} — ${parts.length - left.length}/${parts.length} parça birleşti`,
    '',
    branch ? `Dal: \`${branch}\`` : 'Hiçbir parça birleşmedi.',
    '',
    ...parts.map((p) => `- ${p.ok ? '✓' : '✗'} ${p.id}: ${p.state} — ${p.note}${p.branch ? ` · dal \`${p.branch}\`` : ''}${p.task?.reportFile ? ` · rapor ${path.basename(p.task.reportFile)}` : ''}`),
    '',
    `Harcama: ${k(sum('input') - sum('cached'))} yeni giriş, ${k(sum('cached'))} önbellekten, ${k(sum('output'))} çıkış`,
    ...(left.length ? ['', `Kalanlar düzelince: ekip --repo "${repo}" --base ${branch ?? 'HEAD'} --only ${left.map((p) => p.id).join(',')}`] : []),
  ].join('\n')}\n`);
  return file;
}
