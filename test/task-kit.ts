// Shared by the task engine tests: a small repository and scripted workers (no model is called).
// Secret scanning has its own tests; here it would only start gitleaks hundreds of times.
import './own-settings.ts';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Store } from '../src/store/db.ts';
import { runTask, type Mode } from '../src/engine/task.ts';
import { PolicyError } from '../src/router/policy.ts';
import type { CallSite, Dispatcher, Worker, WorkerCall } from '../src/engine/dispatch.ts';
import type { AgentResult } from '../src/agents/types.ts';
import type { Gate } from '../src/gates/gates.ts';

process.env.PROOFMILL_GITLEAKS = 'off';

export const NODE_TEST: Gate = { name: 'test', kind: 'test', cmd: process.execPath, args: ['--test'] };

export function repo(files: Record<string, string>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-task-'));
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' }).stdout;
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'commit.gpgsign', 'false'); g('config', 'core.autocrlf', 'false');
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), c);
  }
  g('add', '-A'); g('commit', '-qm', 'init');
  return { dir, g };
}

export type Handler = (call: WorkerCall, w: Worker, site: CallSite) => { output?: unknown; text?: string; fail?: string; tokens?: number } | void;

/** Producer is GPT; tests and review come from other families, as the policy requires. */
let sharedStore: Store | undefined;
/** `third`: a Claude account too, so a second model can argue; without it there are two families here. */
export function scripted(handlers: Record<string, Handler>, calls: string[] = [], third = false): Dispatcher {
  const workers: Record<string, Worker> = {
    produce: { role: 'produce', agentId: 'codex', model: 'gpt-x', family: 'gpt', why: 'test' },
    other: { role: 'other', agentId: 'agy', model: 'gemini-x', family: 'gemini', why: 'test' },
  };
  return {
    pick: (role, opts) => {
      if (opts?.notModel && !third) throw new PolicyError('no other model');
      if (opts?.notModel) return { role, agentId: 'claude', model: 'claude-x', family: 'claude', why: 'test' };
      return role.startsWith('produce_') ? workers.produce : { ...workers.other, role };
    },
    async call(w, call, site) {
      calls.push(site.stepKey);
      const key = Object.keys(handlers).find((k) => site.stepKey.startsWith(k));
      if (!key) return { ok: false, reason: `no handler for ${site.stepKey}` };
      const out = handlers[key](call, w, site) ?? {};
      if (out.tokens && sharedStore) {
        sharedStore.db.prepare("INSERT INTO calls (run_id, task_id, step_key, kind, agent_id, family, model, ok, input_tokens, output_tokens, estimated, duration_ms, timed_out, rate_limited) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 0, 0, 0, 0)").run(site.runId ?? null, site.taskId ?? null, site.stepKey, site.kind, w.agentId, w.family, w.model ?? null, out.tokens);
      }
      if (out.fail) return { ok: false, reason: out.fail };
      const result: AgentResult = { agentId: w.agentId, ok: true, output: out.output ?? out.text ?? '', text: out.text ?? '', usage: { estimated: true }, durationMs: 0, exitCode: 0, timedOut: false, rateLimited: false, rawStdout: '', rawStderr: '' };
      return { ok: true, result };
    },
  };
}

export const write = (cwd: string, f: string, c: string) => {
  mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
  writeFileSync(path.join(cwd, f), c);
};

export const VISIBLE = "import {test} from 'node:test';\nimport assert from 'node:assert';\nimport {slug} from '../slug.mjs';\ntest('slug turns a title into a url part', () => assert.equal(slug('Hello World'), 'hello-world'));\n";
export const HIDDEN = "import {test} from 'node:test';\nimport assert from 'node:assert';\nimport {slug} from '../slug.mjs';\ntest('slug handles any title the same way', () => assert.equal(slug('Proofmill Rocks Now'), 'proofmill-rocks-now'));\n";
export const GENERAL = "export const slug = (s) => s.toLowerCase().split(' ').join('-');\n";
export const CHEAT = "export const slug = (s) => (s === 'Hello World' ? 'hello-world' : s);\n";

export const acceptanceHandler: Handler = () => ({
  output: { visible: [{ path: 'test/slug.test.mjs', content: VISIBLE }], hidden: [{ path: 'test/slug.hidden.test.mjs', content: HIDDEN }], notes: '' },
});
/** The robot's place: passes when every text a flow expects is in screen.txt. */
export const ROBOT: Gate = { name: 'play', kind: 'play', cmd: process.execPath, args: ['-e', "const fs=require('node:fs');const s=fs.readFileSync('screen.txt','utf8');for(const f of JSON.parse(fs.readFileSync('proofmill.play.json','utf8')).flows)for(const x of f.steps)if(x.expect&&!s.includes(x.expect)){console.log('✗ '+f.name+': '+x.expect);process.exit(1)}"] };
export const noFindings: Handler = () => ({ output: { summary: 'ok', findings: [], missing_context: [] } });

export async function run(mode: Mode, files: Record<string, string>, handlers: Record<string, Handler>, extra: { risk?: 'low' | 'medium' | 'high'; size?: 'S' | 'M' | 'L'; ui?: boolean; gates?: Gate[]; third?: boolean; fetch?: import('../src/gates/deps.ts').Fetch } = {}) {
  const hiddenDir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-hid-'));
  process.env.PROOFMILL_HIDDEN_DIR = hiddenDir;
  const r = repo(files);
  const store = new Store(':memory:');
  sharedStore = store;
  const calls: string[] = [];
  try {
    const report = await runTask({ repo: r.dir, base: 'HEAD', mode, request: 'add slug(title): lowercase words joined by dashes', dispatcher: scripted(handlers, calls, extra.third), store, gates: extra.gates ?? [NODE_TEST], ui: extra.ui, risk: extra.risk, size: extra.size, fetch: extra.fetch });
    const files = new Map<string, string>();
    for (const f of ['slug.mjs', 'proofmill.play.json', 'test/slug.test.mjs', 'test/slug.hidden.test.mjs']) {
      files.set(f, report.branch ? spawnSync('git', ['show', `${report.branch}:${f}`], { cwd: r.dir, encoding: 'utf8' }).stdout : '');
    }
    const branchFile = (f: string) => files.get(f) ?? '';
    return { report, calls, branchFile, worktrees: spawnSync('git', ['worktree', 'list'], { cwd: r.dir, encoding: 'utf8' }).stdout };
  } finally {
    store.close();
    delete process.env.PROOFMILL_HIDDEN_DIR;
    rmSync(r.dir, { recursive: true, force: true });
    rmSync(hiddenDir, { recursive: true, force: true });
  }
}

export const SPACES = { path: 'test/slug.spaces.test.mjs', content: "import {test} from 'node:test';\nimport assert from 'node:assert';\nimport {slug} from '../slug.mjs';\ntest('collapses spaces', () => assert.equal(slug('A  B'), 'a-b'));\n" };
export const IMAGINED = { path: 'test/slug.imagined.test.mjs', content: "import {test} from 'node:test';\nimport assert from 'node:assert';\nimport {slug} from '../slug.mjs';\ntest('fine', () => assert.equal(slug('A'), 'a'));\n" };
export const BASE_FILES = { 'slug.mjs': 'export const slug = (s) => s;\n', 'package.json': '{"type":"module"}\n' };

