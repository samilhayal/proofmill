// Machine gates: build, lint, type check and tests run by
// the engine, 0 tokens. A test gate passes only when tests really ran (zero matches is a
// failure), and every result is recorded as evidence bound to the exact code state.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCompact } from '../tools/output.ts';
import { failureSignature } from './baseline.ts';
import { excludeFactoryDir } from '../worktree/worktree.ts';
import type { Store } from '../store/db.ts';
import { faultIn } from './fault.ts';

export type GateKind = 'test' | 'build' | 'lint' | 'typecheck' | 'play';

/** The robot user (src/play) runs as a gate in every project that has a proofmill.play.json. */
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.ts');
const withPlay = (repo: string, gates: Gate[]): Gate[] =>
  existsSync(path.join(repo, 'proofmill.play.json')) && !gates.some((g) => g.kind === 'play') ? [...gates, { name: 'play', kind: 'play', cmd: process.execPath, args: [CLI, 'play', '--repo', '.'] }] : gates;

export interface Gate {
  name: string;
  kind: GateKind;
  cmd: string;
  args: string[];
  timeoutMs?: number;
}

export interface TestCounts {
  /** Discovered, including skipped. */
  total: number;
  /** Actually ran: passed + failed. Zero means no test ran, whatever total says. */
  executed: number;
  failed: number;
  /** Failing test names, when the runner's output names them. */
  failedNames: string[];
  /** Titles of every test that ran, only from a runner's own JSON report. */
  ranNames?: string[];
  runner: string;
}

export interface GateResult {
  gate: string;
  kind: GateKind;
  ok: boolean;
  exitCode: number;
  /** What a model sees. */
  text: string;
  stateId: string;
  tests?: TestCounts;
  reason?: string;
  /**
   * False when the run cannot stand as evidence at all (timed out, could not start, changed the
   * tree, state unreadable). Baseline comparison never clears an invalid run.
   */
  valid: boolean;
  evidenceId?: number;
  /** The full output without times and work folders, to tell an old failure from a new one. */
  signature?: string;
  /** What on this computer the failure points at (fault.ts); a suspicion until the old code fails the same way. */
  fault?: string;
  /** The end of the full output, for the engine's own parsing (not sent to a model, not stored). */
  output?: string;
}

/**
 * Gates for a repository: `proofmill.gates.json` at the root when present (a protected file, see
 * tests/lock.ts), else detected from package.json scripts.
 */
export function loadGates(repo: string): Gate[] {
  const file = path.join(repo, 'proofmill.gates.json');
  if (existsSync(file)) {
    const g = JSON.parse(readFileSync(file, 'utf8')) as { gates: Gate[] };
    for (const x of g.gates) {
      if (!x.name || !x.cmd || !Array.isArray(x.args) || !['test', 'build', 'lint', 'typecheck', 'play'].includes(x.kind)) {
        throw new Error(`proofmill.gates.json: bad gate ${JSON.stringify(x)}`);
      }
    }
    return withPlay(repo, g.gates);
  }
  const pkgFile = path.join(repo, 'package.json');
  if (!existsSync(pkgFile)) return withPlay(repo, []);
  const scripts = (JSON.parse(readFileSync(pkgFile, 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
  const out: Gate[] = [];
  const add = (kind: GateKind, script: string) => {
    if (scripts[script]) out.push({ name: script, kind, cmd: 'npm', args: script === 'test' ? ['test'] : ['run', script] });
  };
  add('typecheck', scripts.typecheck ? 'typecheck' : 'tsc');
  add('lint', 'lint');
  add('build', 'build');
  add('test', 'test');
  return withPlay(repo, out);
}

// Machine-readable reports. A runner's own JSON is preferred to reading its console text; the
// text parser below stays as the fallback for runners and scripts the report cannot reach.
const NODE_REPORTER_SRC = `// Written by proofmill for each test gate run: node:test events to one JSON summary.
export default async function* (source) {
  const tests = [];
  for await (const e of source) {
    if (e.type !== 'test:pass' && e.type !== 'test:fail') continue;
    const d = e.data;
    if (d.details?.type === 'suite') continue;
    const status = d.skip !== undefined || d.todo !== undefined ? 'skip' : e.type === 'test:fail' ? 'fail' : 'pass';
    tests.push({ name: d.name, file: d.file, status });
  }
  yield JSON.stringify({ reporter: 'proofmill-node', tests });
}
`;

type ReportKind = 'jest' | 'node';

/**
 * Which runner a test gate starts, when its JSON report can be asked for safely: one command
 * (no chaining, so the added flags reach the runner) that does not already choose a reporter.
 */
export function reportKind(repo: string, gate: Gate): ReportKind | undefined {
  const c = command(repo, gate);
  if (!c) return undefined;
  const text = [path.basename(c[0]).replace(/\.(exe|cmd)$/i, ''), ...c.slice(1)].join(' ');
  if (c.includes('--')) return undefined; // added flags after a terminator would be read as test names
  if (/^(?:npx\s+)?jest(?:\s|$)/.test(text) && !/--json|--outputFile|--watch/.test(text)) return 'jest';
  if (/^node\s(?:.*\s)?--test(?:\s|$)/.test(text) && !/--test-reporter/.test(text)) return 'node';
  return undefined;
}

/**
 * The command a gate really runs, as program and arguments: an npm script split into words (only
 * a plain one: no chaining, redirection or expansion), else the gate's own command.
 */
function command(repo: string, gate: Gate): string[] | undefined {
  if (gate.cmd !== 'npm') return [gate.cmd, ...gate.args];
  const script = gate.args[0] === 'test' ? 'test' : gate.args[0] === 'run' ? gate.args[1] : undefined;
  if (!script || gate.args.length !== (script === 'test' ? 1 : 2)) return undefined;
  try {
    const scripts = (JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
    // npm would also run pre/post scripts; calling the runner directly would skip them.
    const text = scripts[script];
    if (!text || scripts[`pre${script}`] || scripts[`post${script}`] || /&&|\|\||[;|&<>`$%^]/.test(text)) return undefined;
    return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  } catch {
    return undefined;
  }
}

/**
 * A fresh folder for one run's report under .proofmill/runs/, so no other run's file is read and
 * nothing outside the repo is written: a linked .proofmill or runs folder means no report.
 */
function reportDir(repo: string): string | undefined {
  try {
    let at = repo;
    for (const part of ['.proofmill', 'runs']) {
      at = path.join(at, part);
      if (existsSync(at) && !lstatSync(at).isDirectory()) return undefined;
      mkdirSync(at, { recursive: true });
      if (lstatSync(at).isSymbolicLink()) return undefined;
    }
    return path.relative(repo, mkdtempSync(path.join(at, 'r-'))).replace(/\\/g, '/');
  } catch {
    return undefined;
  }
}

function withReport(repo: string, gate: Gate, kind: ReportKind, dir: string): Gate {
  const report = `${dir}/report.json`;
  let extra: string[];
  if (kind === 'jest') {
    extra = ['--json', `--outputFile=${report}`];
  } else {
    writeFileSync(path.join(repo, dir, 'node-report.mjs'), NODE_REPORTER_SRC, { flag: 'wx' });
    extra = ['--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=./${dir}/node-report.mjs`, `--test-reporter-destination=${report}`];
  }
  if (kind === 'jest') {
    // jest reads flags anywhere, so npm can pass them through.
    const sep = gate.cmd === 'npm' ? ['--'] : [];
    return { ...gate, args: [...gate.args, ...sep, ...extra] };
  }
  // node ignores flags after the test file patterns, which is where npm would put them: run the
  // script's own command with the flags right after `node`.
  const c = command(repo, gate)!;
  return { ...gate, cmd: c[0], args: [...extra, ...c.slice(1)] };
}

/** Test counts from a runner's JSON report; undefined when it is missing or not understood. */
export function parseTestReport(json: string, kind: ReportKind, repo = ''): TestCounts | undefined {
  let j: any;
  try {
    j = JSON.parse(json);
  } catch {
    return undefined;
  }
  const uniq = (xs: string[]) => [...new Set(xs)];
  if (kind === 'jest') {
    if (typeof j?.numTotalTests !== 'number' || !Array.isArray(j.testResults)) return undefined;
    const names: string[] = [];
    for (const suite of j.testResults) {
      const failedTests = (suite.assertionResults ?? []).filter((a: any) => a.status === 'failed');
      for (const a of failedTests) names.push(a.fullName ?? [...(a.ancestorTitles ?? []), a.title].join(' › '));
      if (suite.status === 'failed' && !failedTests.length) {
        names.push(`suite failed to run: ${repo ? path.relative(repo, suite.name).replace(/\\/g, '/') : suite.name}`);
      }
    }
    // A suite that fails to start has no failed test of its own; it still counts as a failure.
    const failed = j.numFailedTests + (j.numRuntimeErrorTestSuites ?? 0);
    return { runner: 'jest', total: j.numTotalTests, executed: j.numPassedTests + failed, failed, failedNames: uniq(names), ranNames: j.testResults.flatMap((s: any) => (s.assertionResults ?? []).filter((a: any) => a.status === 'passed' || a.status === 'failed').map((a: any) => String(a.title))) };
  }
  if (j?.reporter !== 'proofmill-node' || !Array.isArray(j.tests)) return undefined;
  const ran = j.tests.filter((x: any) => x.status !== 'skip');
  const fails = ran.filter((x: any) => x.status === 'fail').map((x: any) => String(x.name));
  return { runner: 'node:test', total: j.tests.length, executed: ran.length, failed: fails.length, failedNames: uniq(fails), ranNames: ran.map((x: any) => String(x.name)) };
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/**
 * Test counts from common runners' default output; undefined when no runner summary is found.
 * Every summary in the output is counted (a gate may run several suites), and `executed`
 * (passed + failed) is kept apart from `total`, which can include skipped tests.
 */
export function parseTestOutput(raw: string): TestCounts | undefined {
  const t = raw.replace(ANSI, '').replace(/\r\n/g, '\n');
  const sum = (re: RegExp) => [...t.matchAll(re)].reduce((s, m) => s + Number(m[1]), 0);
  const uniq = (xs: string[]) => [...new Set(xs)];

  // node:test (spec reporter): ℹ tests / ℹ pass / ℹ fail per run
  if (/^ℹ tests \d+$/m.test(t)) {
    const names: string[] = [];
    for (const block of t.split('✖ failing tests:').slice(1)) {
      names.push(...[...block.matchAll(/^\s*✖ (.+?) \([\d.]+m?s\)\s*$/gm)].map((m) => m[1].trim()));
    }
    const passed = sum(/^ℹ pass (\d+)$/gm);
    const failed = sum(/^ℹ fail (\d+)$/gm) + sum(/^ℹ cancelled (\d+)$/gm);
    return { runner: 'node:test', total: sum(/^ℹ tests (\d+)$/gm), executed: passed + failed, failed, failedNames: uniq(names) };
  }
  // jest: "Tests:       2 failed, 1 skipped, 40 passed, 43 total"
  const jest = [...t.matchAll(/^Tests:\s+(.*?)(\d+) total/gm)];
  if (jest.length) {
    const n = (k: string) => jest.reduce((s, m) => s + Number(m[1].match(new RegExp(`(\\d+) ${k}`))?.[1] ?? 0), 0);
    // A suite that fails to start has no test names; it is named by its file ("FAIL <file>" above it).
    const names: string[] = [];
    let lastFile = '';
    for (const line of t.split('\n')) {
      const file = line.match(/^\s*FAIL\s+(\S+)/);
      if (file) lastFile = file[1];
      const bullet = line.match(/^\s*● (.+?)\s*$/);
      if (!bullet) continue;
      names.push(/^Test suite failed to run/.test(bullet[1]) ? `suite failed to run: ${lastFile || 'unknown'}` : bullet[1]);
    }
    return { runner: 'jest', total: jest.reduce((s, m) => s + Number(m[2]), 0), executed: n('passed') + n('failed'), failed: n('failed'), failedNames: uniq(names) };
  }
  // vitest: " Tests  2 failed | 40 passed | 1 skipped (43)"
  const vit = [...t.matchAll(/^\s*Tests\s+(.*?)\((\d+)\)\s*$/gm)];
  if (vit.length) {
    const n = (k: string) => vit.reduce((s, m) => s + Number(m[1].match(new RegExp(`(\\d+) ${k}`))?.[1] ?? 0), 0);
    const names = [...t.matchAll(/^\s*(?:FAIL|×)\s+(.+?)(?:\s+\d+m?s)?\s*$/gm)].map((m) => m[1]);
    return { runner: 'vitest', total: vit.reduce((s, m) => s + Number(m[2]), 0), executed: n('passed') + n('failed'), failed: n('failed'), failedNames: uniq(names) };
  }
  // pytest: "=== 2 failed, 40 passed, 1 skipped in 1.23s ==="
  const py = [...t.matchAll(/^=+ (.*?) in [\d.]+s(?: \([\d:]+\))? =+$/gm)].filter((m) => /\b(passed|failed|errors?|skipped|deselected)\b/.test(m[1]));
  if (py.length) {
    const n = (k: string) => py.reduce((s, m) => s + Number(m[1].match(new RegExp(`(\\d+) ${k}`))?.[1] ?? 0), 0);
    const failed = n('failed') + n('errors?');
    const names = [...t.matchAll(/^(?:FAILED|ERROR) (\S+)/gm)].map((m) => m[1]);
    return { runner: 'pytest', total: n('passed') + failed + n('skipped'), executed: n('passed') + failed, failed, failedNames: uniq(names) };
  }
  // cargo: "test result: FAILED. 40 passed; 2 failed; 0 ignored"
  const cargo = [...t.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/gm)];
  if (cargo.length) {
    const passed = cargo.reduce((s, m) => s + Number(m[1]), 0);
    const failed = cargo.reduce((s, m) => s + Number(m[2]), 0);
    const ignored = cargo.reduce((s, m) => s + Number(m[3]), 0);
    const names = [...t.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((m) => m[1]);
    return { runner: 'cargo', total: passed + failed + ignored, executed: passed + failed, failed, failedNames: uniq(names) };
  }
  // go test -v: results are printed per package; names are qualified with the package from the
  // "ok/FAIL <pkg>" line that closes each package, so TestParse in two packages stays distinct.
  let pending: { name: string; failed: boolean }[] = [];
  const goResults: { name: string; failed: boolean }[] = [];
  let skipped = 0;
  for (const line of t.split('\n')) {
    const r = line.match(/^\s*--- (PASS|FAIL|SKIP): (\S+)/);
    if (r) {
      if (r[1] === 'SKIP') skipped++;
      else pending.push({ name: r[2], failed: r[1] === 'FAIL' });
      continue;
    }
    const pkg = line.match(/^(?:ok|FAIL|---)\s+(\S+)\s+(?:[\d.]+s|\(cached\)|\[)/);
    if (pkg && pending.length) {
      goResults.push(...pending.map((p) => ({ ...p, name: `${pkg[1]}.${p.name}` })));
      pending = [];
    }
  }
  goResults.push(...pending);
  if (goResults.length + skipped > 0) {
    const fails = goResults.filter((x) => x.failed).map((x) => x.name);
    return { runner: 'go', total: goResults.length + skipped, executed: goResults.length, failed: fails.length, failedNames: uniq(fails) };
  }
  return undefined;
}

/**
 * Identity of the code state evidence belongs to: HEAD sha when clean, else HEAD plus a hash of
 * the uncommitted diff and untracked files. Any change to the code yields a new id, which voids
 * older evidence (§5c rule 3).
 */
export class StateError extends Error {}

export function stateId(repo: string): string {
  // Every git read must succeed: a failed read that returns nothing would look like a clean tree.
  const g = (args: string[]): Buffer => {
    const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: repo, encoding: 'buffer', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
    if (r.error || r.status !== 0) {
      throw new StateError(`cannot read code state: git ${args[0]} failed (${r.error?.message ?? `exit ${r.status}`})`);
    }
    return r.stdout;
  };
  const rev = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  const hasHead = rev.status === 0;
  const head = hasHead ? rev.stdout.trim() : 'no-commit';
  // Before the first commit there is no HEAD to diff against: staged content plus unstaged edits.
  const diff = hasHead ? g(['diff', 'HEAD', '--binary']) : Buffer.concat([g(['diff', '--cached', '--binary']), Buffer.from('\0'), g(['diff', '--binary'])]);
  const untracked = g(['ls-files', '-z', '--others', '--exclude-standard']).toString()
    .split('\0')
    .filter((f) => f && !f.startsWith('.proofmill/'))
    .sort();
  if (!diff.length && !untracked.length) return head;
  const h = createHash('sha256').update(diff);
  for (const f of untracked) {
    h.update(`\0${f}\0`);
    try {
      const full = path.join(repo, f);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        // A link's identity is where it points and what is there now.
        h.update(`link:${readlinkSync(full)}\0`);
        h.update(readFileSync(full));
      } else if (st.isFile()) {
        h.update(readFileSync(full));
      }
    } catch (e) {
      throw new StateError(`cannot read untracked ${f}: ${(e as Error).message}`);
    }
  }
  return `${head}+dirty:${h.digest('hex').slice(0, 16)}`;
}

export function runGate(repo: string, gate: Gate, rec?: { store: Store; taskId: number }): GateResult {
  const state = stateId(repo);
  // The report lives in .proofmill/, kept out of git; a repo that tracks files there gets no report.
  const tracked = spawnSync('git', ['ls-files', '--', '.proofmill'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  let kind = gate.kind === 'test' && tracked.status === 0 && !tracked.stdout.trim() ? reportKind(repo, gate) : undefined;
  if (kind) excludeFactoryDir(repo);
  const dir = kind ? reportDir(repo) : undefined;
  if (!dir) kind = undefined;
  const run = kind && dir ? withReport(repo, gate, kind, dir) : gate;
  const r = runCompact(run.cmd, run.args, { cwd: repo, timeoutMs: gate.timeoutMs });
  let ok = r.exitCode === 0 && !r.timedOut;
  let reason: string | undefined;
  let tests: TestCounts | undefined;
  if (gate.kind === 'test') {
    const file = dir ? path.join(repo, dir, 'report.json') : undefined;
    const report = kind && file && existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    tests = (report !== undefined && kind ? parseTestReport(report, kind, repo) : undefined) ?? parseTestOutput(r.raw);
    if (dir) rmSync(path.join(repo, dir), { recursive: true, force: true });
    if (!tests) {
      ok = false;
      reason = 'no test summary found: cannot tell how many tests ran';
    } else if (tests.executed === 0) {
      ok = false;
      reason = tests.total > 0 ? `zero tests ran (${tests.total} found, all skipped)` : 'zero tests ran';
    } else if (tests.failed > 0 && r.exitCode === 0) {
      ok = false;
      reason = `runner exited 0 but reported ${tests.failed} failed`;
    }
  }
  // A gate that edits the code (snapshots, formatters) tested something other than what it is
  // recorded against; the evidence would lie, so the gate fails.
  let valid = !r.timedOut && !/^could not run /m.test(r.text);
  let after: string;
  try {
    after = stateId(repo);
  } catch (e) {
    after = `unreadable: ${(e as Error).message}`;
  }
  if (after !== state) {
    ok = false;
    valid = false;
    reason = 'the gate changed the working tree; its result is not evidence for the state it ran on';
  }
  if (r.timedOut) reason = 'timed out';
  else if (r.exitCode !== 0 && !reason) reason = (gate.kind === 'play' && /^✗ (.+)$/m.exec(r.raw)?.[1].slice(0, 300)) || `exit ${r.exitCode}`;
  const result: GateResult = { gate: gate.name, kind: gate.kind, ok, valid, exitCode: r.exitCode, text: r.text, stateId: state, tests, reason, signature: failureSignature(r.raw), output: r.raw.slice(-200_000) };
  const fault = ok ? undefined : faultIn(r.raw, r.exitCode);
  if (fault) result.fault = fault;
  if (rec) {
    result.evidenceId = rec.store.addEvidence({
      taskId: rec.taskId,
      kind: 'gate',
      name: gate.name,
      stateId: state,
      ok,
      detail: { exitCode: r.exitCode, reason, tests: tests && { ...tests, ranNames: undefined }, valid },
    });
  }
  return result;
}
