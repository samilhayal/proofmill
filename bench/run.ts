// Measurement round: does the factory beat a single direct model call?
//
// For each task in bench/tasks.json, two arms run on fresh copies of bench/project:
//   proofmill — the full task engine (tests first, checks, hidden tests, blind review)
//   direct  — one producer call with the same request, the way a person would ask a CLI
// Afterwards a judge test the workers never saw (bench/oracles/<task>.test.js) runs on what each
// arm delivered. Recorded per arm: oracle result, factory status, model tokens, wall time.
//
//   node bench/run.ts            plan and token estimate only (no model is called)
//   node bench/run.ts --go       run every task
//   node bench/run.ts --go --only feat-discount,bug-format --arms proofmill

import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeAdapter } from '../src/agents/fake.ts';
import { buildRepoMap } from '../src/context/repomap.ts';
import { policyDispatcher } from '../src/engine/dispatch.ts';
import { loadPolicy } from '../src/router/policy.ts';
import * as P from '../src/engine/prompts.ts';
import { runTask, type Mode } from '../src/engine/task.ts';
import { assemblePrompt } from '../src/context/assemble.ts';
import { Store, type Risk } from '../src/store/db.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
interface Task { id: string; mode: Mode; risk: Risk; request: string }
type Arm = 'proofmill' | 'direct';
interface ArmResult {
  task: string;
  arm: Arm;
  oracle: 'pass' | 'fail' | 'nothing delivered';
  oracleNote: string;
  status?: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  claudeTokens: number;
  accounts: string;
  seconds: number;
  error?: string;
}

const args = process.argv.slice(2);
const go = args.includes('--go');
const opt = (k: string) => {
  const i = args.indexOf(k);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${k} needs a value`);
  return v;
};
// --fake: scripted workers that change nothing, to check this runner without calling a model.
const fake = args.includes('--fake');
const agents = fake ? ['codex', 'codex-ek', 'agy', 'claude'].map((id) => fakeAdapter(id, id.startsWith('codex') ? 'gpt' : id === 'agy' ? 'gemini' : 'claude', () => ({ answer: 'nothing' }))) : undefined;
const only = opt('--only')?.split(',');
const arms = (opt('--arms')?.split(',') ?? ['proofmill', 'direct']) as Arm[];
const allTasks = JSON.parse(readFileSync(path.join(HERE, 'tasks.json'), 'utf8')) as Task[];
// Selectors are checked before anything runs: a typo must never start (other) model calls.
for (const a of arms) if (a !== 'proofmill' && a !== 'direct') throw new Error(`unknown arm "${a}" (proofmill, direct)`);
for (const id of only ?? []) if (!allTasks.some((t) => t.id === id)) throw new Error(`unknown task "${id}"`);
const tasks = allTasks.filter((t) => !only || only.includes(t.id));
if (!tasks.length || !arms.length) throw new Error('nothing selected');

const git = (cwd: string, a: string[]) => {
  const r = spawnSync('git', a, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

function freshRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-bench-'));
  try {
    return initRepo(dir);
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

function initRepo(dir: string): string {
  cpSync(path.join(HERE, 'project'), dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['-c', 'user.name=bench', '-c', 'user.email=bench@local', 'add', '-A']);
  git(dir, ['-c', 'user.name=bench', '-c', 'user.email=bench@local', '-c', 'core.autocrlf=false', 'commit', '-qm', 'initial']);
  return dir;
}

/** Runs the hidden judge test on a checkout; the file is removed again afterwards. */
function judge(dir: string, task: string): { ok: boolean; note: string } {
  const rel = path.join('test', '__oracle.test.js');
  writeFileSync(path.join(dir, rel), readFileSync(path.join(HERE, 'oracles', `${task}.test.js`)));
  const r = spawnSync(process.execPath, ['--test', rel], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  rmSync(path.join(dir, rel), { force: true });
  const out = `${r.stdout}${r.stderr}`;
  const fails = [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
  return { ok: r.status === 0, note: r.status === 0 ? 'all oracle cases pass' : `failing: ${fails.join('; ') || out.slice(-300)}` };
}

// One store for the whole round: account balancing reads past usage from it, and a fresh store per
// copy would send every call to the same account.
const STATE = path.join(HERE, 'results', process.argv.includes('--fake') ? 'fake-state.db' : 'state.db');
mkdirSync(path.dirname(STATE), { recursive: true });
/** Usage of one arm: only the calls of the runs it created (other processes may share the store). */
function usage(runIds: number[]) {
  const db = new DatabaseSync(STATE, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT agent_id, model, input_tokens, output_tokens FROM calls WHERE run_id IN (${runIds.map(() => '?').join(',') || 'NULL'})`).all(...runIds) as { agent_id: string; model: string; input_tokens: number | null; output_tokens: number | null }[];
    const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((s, r) => s + f(r), 0);
    return {
      accounts: [...new Set(rows.map((r) => r.agent_id))].join('+'),
      calls: rows.length,
      inputTokens: sum((r) => r.input_tokens ?? 0),
      outputTokens: sum((r) => r.output_tokens ?? 0),
      claudeTokens: sum((r) => (/claude|sonnet|opus|haiku/i.test(`${r.agent_id} ${r.model}`) ? (r.input_tokens ?? 0) + (r.output_tokens ?? 0) : 0)),
    };
  } finally {
    db.close();
  }
}

const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
/** Keeps what each arm delivered (diff, factory report, test files) for a post-mortem. */
function keep(dir: string, t: Task, arm: Arm, ref: string) {
  const out = path.join(HERE, 'results', STAMP, `${t.id}-${arm}`);
  mkdirSync(out, { recursive: true });
  const base = git(dir, ['rev-list', '--max-parents=0', 'HEAD']).split('\n')[0];
  let args2: string[];
  if (ref) args2 = ['diff', base, ref];
  else {
    git(dir, ['add', '-A']);
    args2 = ['diff', '--cached', base];
  }
  const d = spawnSync('git', args2, { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  writeFileSync(path.join(out, 'change.diff'), d.status === 0 ? d.stdout : `git ${args2.join(' ')} failed: ${d.stderr}`);
  const reports = path.join(dir, '.proofmill', 'reports');
  try { cpSync(reports, path.join(out, 'reports'), { recursive: true }); } catch { /* direct arm has none */ }
}

async function runArm(t: Task, arm: Arm): Promise<ArmResult> {
  const started = Date.now();
  let dir = '';
  let store: Store | undefined;
  const runIds: number[] = [];
  const res: ArmResult = { task: t.id, arm, oracle: 'nothing delivered', oracleNote: '', calls: 0, inputTokens: 0, outputTokens: 0, claudeTokens: 0, accounts: '', seconds: 0 };
  try {
    dir = freshRepo();
    store = new Store(STATE);
    const d = policyDispatcher(store, loadPolicy(), agents);
    if (arm === 'proofmill') {
      const report = await runTask({ repo: dir, base: 'HEAD', mode: t.mode, risk: t.risk, request: t.request, dispatcher: d, store });
      runIds.push(report.runId);
      res.status = report.status;
      keep(dir, t, arm, report.commit ?? '');
      if (report.commit) {
        git(dir, ['checkout', '-q', '--detach', report.commit]);
        const j = judge(dir, t.id);
        res.oracle = j.ok ? 'pass' : 'fail';
        res.oracleNote = j.note;
      } else {
        res.oracleNote = `no commit (${report.steps.filter((s) => !s.ok).map((s) => `${s.step}: ${s.note.split('\n')[0]}`).join(' | ')})`;
      }
    } else {
      const role = t.mode === 'quick' ? 'produce_low' : `produce_${t.risk}`;
      const w = d.pick(role);
      const runId = store.createRun({ mode: t.mode, title: `direct ${t.id}`, budgetCalls: 1 });
      runIds.push(runId);
      const taskId = store.createTask({ runId, title: t.id, risk: t.risk, budgetCalls: 1, verifyReserve: 0 });
      const prompt = assemblePrompt({ stepTemplate: P.PRODUCE, context: [P.section('request', t.request), P.section('repo_map', buildRepoMap({ cwd: dir, maxTokens: 3_000 }).text)].join('\n\n') });
      const r = await d.call(w, { prompt, cwd: dir, mode: 'write', timeoutMs: 15 * 60_000, allowCommands: ['node --test'] }, { runId, taskId, stepKey: 'direct', kind: 'produce' });
      res.status = r.ok ? 'answered' : `failed: ${r.reason}`;
      keep(dir, t, arm, '');
      const j = judge(dir, t.id);
      res.oracle = j.ok ? 'pass' : 'fail';
      res.oracleNote = j.note;
    }
  } catch (e) {
    res.error = (e as Error).message;
  } finally {
    store?.close();
    if (store) Object.assign(res, usage(runIds));
    res.seconds = Math.round((Date.now() - started) / 1000);
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  return res;
}

// Rough per-arm input estimates from the trial run (codex carries ~20k of fixed context per call).
const EST: Record<Arm, Record<Mode, number>> = {
  proofmill: { quick: 90_000, feature: 120_000, debug: 120_000 },
  direct: { quick: 60_000, feature: 70_000, debug: 70_000 },
};

if (!go) {
  const store = new Store(':memory:');
  const d = policyDispatcher(store, loadPolicy(), agents);
  let total = 0;
  for (const t of tasks) {
    const prod = d.pick(t.mode === 'quick' ? 'produce_low' : `produce_${t.risk}`);
    const est = arms.reduce((s, a) => s + EST[a][t.mode], 0);
    total += est;
    console.log(`${t.id.padEnd(14)} ${t.mode}/${t.risk}  producer ${prod.agentId}·${prod.model}·${prod.effort}  arms ${arms.join('+')}  ~${Math.round(est / 1000)}k input`);
  }
  store.close();
  console.log(`total ~${Math.round(total / 1000)}k input tokens (estimate). Add --go to run.`);
} else {
  const results: ArmResult[] = [];
  for (const t of tasks) {
    for (const a of arms) {
      console.log(`▶ ${t.id} / ${a}`);
      const r = await runArm(t, a);
      results.push(r);
      console.log(`  ${r.oracle} · ${r.status ?? '-'} · ${r.calls} calls (${r.accounts})  · ${r.inputTokens} in / ${r.outputTokens} out · ${r.seconds}s${r.error ? ` · error: ${r.error}` : ''}`);
    }
  }
  mkdirSync(path.join(HERE, 'results'), { recursive: true });
  mkdirSync(path.join(HERE, 'results', STAMP), { recursive: true });
  writeFileSync(path.join(HERE, 'results', STAMP, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`saved bench/results/${STAMP}/`);
}
