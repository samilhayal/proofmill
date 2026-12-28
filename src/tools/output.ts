// Command output compaction. The engine runs checks (tests, build, lint, type check) itself and
// gives a model only what it must act on: the failing test, the assertion, file:line. Rules:
// - The exit code is always the command's own; compaction never changes pass/fail.
// - On failure the model always gets failure detail: if a filter left too little, the raw tail
//   is appended.
// - The command runs once (no doubled side effects).

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface CompactResult {
  exitCode: number;
  timedOut: boolean;
  /** What a model sees. */
  text: string;
  /** stdout+stderr as received. */
  raw: string;
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const strip = (s: string) => s.replace(ANSI, '').replace(/\r\n/g, '\n');

const RAW_TAIL_LINES = 60;
const MIN_FAILURE_CHARS = 200;
const MAX_FAILURE_LINES = 200;

const DIAGNOSTIC = /\b(error|errors|fail(ed|ure|ing)?|assert(ion)?|exception|panic(ked)?|expected|actual|traceback|cannot|undefined|not found|denied|refused|segfault|fatal)\b|✖|✗|×|\bE\d{3,}\b|:\d+:\d+|\(\S+:\d+(:\d+)?\)/i;

/**
 * Failure view that does not depend on where the diagnostic sits: every diagnostic-looking line
 * with 2 lines of context, plus the last 15 lines, capped at MAX_FAILURE_LINES. A long teardown
 * after an assertion can no longer push the assertion out.
 */
export function failureExcerpt(text: string): string {
  const lines = text.trimEnd().split('\n');
  if (lines.length <= RAW_TAIL_LINES) return lines.join('\n');
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (DIAGNOSTIC.test(l)) for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 2); j++) keep.add(j);
  });
  for (let j = Math.max(0, lines.length - 15); j < lines.length; j++) keep.add(j);
  const idx = [...keep].sort((a, b) => a - b).slice(0, MAX_FAILURE_LINES);
  const out: string[] = [];
  let prev = -1;
  for (const i of idx) {
    if (i !== prev + 1) out.push(`… (${i - prev - 1} lines omitted)`);
    out.push(lines[i]);
    prev = i;
  }
  if (keep.size > MAX_FAILURE_LINES) out.push(`… (${keep.size - MAX_FAILURE_LINES} more diagnostic lines; full output in logs)`);
  return out.join('\n');
}

function tail(text: string, n: number): string {
  const lines = text.trimEnd().split('\n');
  return (lines.length > n ? [`… (${lines.length - n} lines above omitted)`] : []).concat(lines.slice(-n)).join('\n');
}

/** True when the command is node's built-in runner, directly or through an npm script. */
export function isNodeTest(cmd: string, args: string[], cwd: string): boolean {
  const base = path.basename(cmd).replace(/\.(exe|cmd)$/i, '');
  if (base === 'node') return args.includes('--test');
  if (base === 'npm' && (args[0] === 'test' || args[0] === 't' || (args[0] === 'run' && args[1] === 'test'))) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
      return /\bnode\b[^&|;]*--test\b/.test(pkg.scripts?.test ?? '');
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * node --test (spec reporter): on success one summary line; on failure the "failing tests"
 * block, which carries names, file:line, actual/expected and the stack head.
 */
export function summarizeNodeTest(raw: string, exitCode: number): string {
  const text = strip(raw);
  const stat = (k: string) => text.match(new RegExp(`^ℹ ${k} (\\d+)`, 'm'))?.[1];
  const summary = `node:test ${exitCode === 0 ? 'PASS' : 'FAIL'} · tests ${stat('tests') ?? '?'} · pass ${stat('pass') ?? '?'} · fail ${stat('fail') ?? '?'}${Number(stat('skipped') ?? 0) ? ` · skipped ${stat('skipped')}` : ''}`;
  if (exitCode === 0) return summary;
  const i = text.indexOf('✖ failing tests:');
  if (i < 0) return `${summary}\n${tail(text, RAW_TAIL_LINES)}`;
  const block = text
    .slice(i)
    .split('\n')
    .filter((l) => !/^\s*at (?:node:|async Promise|process\.|TestContext|Test\.|Suite\.|run \(node:)/.test(l))
    .join('\n')
    .trimEnd();
  return `${summary}\n${block}`;
}

// No %: cmd.exe expands %VAR% after our check. No quotes, &, |, <, >, ^, spaces.
const SAFE_ARG = /^[\w@+=:,./\\*-]+$/;

/**
 * Windows .cmd shims (npm, npx, pnpm, yarn, bunx) cannot be spawned without a shell, and a shell
 * concatenates arguments unescaped. npm/npx run through node + their JS entry instead; other
 * shims get a shell only when every argument is plain (no quotes, &, |, <, >, ^, spaces).
 */
export function resolveInvocation(cmd: string, args: string[]): { file: string; args: string[]; shell: boolean } {
  if (process.platform !== 'win32') return { file: cmd, args, shell: false };
  const base = path.basename(cmd).replace(/\.(cmd|bat)$/i, '').toLowerCase();
  if (/^(npm|npx|pnpm|yarn|bunx)$/.test(base) && cmd !== base) {
    // An explicit shim path must not be swapped for the npm bundled with this node.
    throw new Error(`refusing to run ${JSON.stringify(cmd)}: pass the bare command name for Windows shims`);
  }
  if (base === 'npm' || base === 'npx') {
    const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', `${base}-cli.js`);
    if (existsSync(cli)) return { file: process.execPath, args: [cli, ...args], shell: false };
  }
  if (/^(npm|npx|pnpm|yarn|bunx)$/.test(base)) {
    const bad = args.find((a) => !SAFE_ARG.test(a));
    if (bad !== undefined) throw new Error(`refusing to pass argument ${JSON.stringify(bad)} through a Windows shell`);
    return { file: [cmd, ...args].join(' '), args: [], shell: true };
  }
  return { file: cmd, args, shell: false };
}

export function runCompact(cmd: string, args: string[], opts: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }): CompactResult {
  const nodeTest = isNodeTest(cmd, args, opts.cwd);
  // A parent test runner's context would switch the child to a machine reporter; the engine
  // always reads the human spec reporter.
  const { NODE_TEST_CONTEXT: _ctx, ...childEnv } = opts.env ?? process.env;
  const inv = resolveInvocation(cmd, args);
  const r = spawnSync(inv.file, inv.args, {
    cwd: opts.cwd,
    env: childEnv,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 10 * 60_000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    shell: inv.shell,
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  const exitCode = r.status ?? (timedOut ? 124 : 1);
  // A launch failure (ENOENT, EACCES, ENOBUFS) has no output of its own; say what happened.
  const launchError = r.error && !timedOut ? `could not run ${cmd}: ${(r.error as NodeJS.ErrnoException).code ?? ''} ${r.error.message}`.trim() : '';
  const raw = `${r.stdout ?? ''}${r.stderr ?? ''}${launchError ? `\n${launchError}\n` : ''}`;
  let text = nodeTest ? summarizeNodeTest(raw, exitCode) : exitCode === 0 ? tail(strip(raw), RAW_TAIL_LINES) : failureExcerpt(strip(raw));
  // A filter that left too little of a failure gets the raw diagnostics appended.
  if (nodeTest && exitCode !== 0 && text.length < MIN_FAILURE_CHARS) text = `${text}\n--- full output (diagnostics) ---\n${failureExcerpt(strip(raw))}`;
  if (launchError && !text.includes(launchError)) text = `${launchError}\n${text}`;
  if (timedOut) text = `TIMEOUT after ${opts.timeoutMs ?? 600_000} ms\n${text}`;
  return { exitCode, timedOut, text, raw };
}
