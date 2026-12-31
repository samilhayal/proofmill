// Runs one agent call: sanitized environment, hard timeout with process-tree kill,
// schema validation, usage accounting. Never uses a shell.

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAgentEnv } from '../security/env.ts';
import { diffSnapshots, snapshot } from '../security/read-guard.ts';
import { agentGitEnv } from '../worktree/worktree.ts';
import { validate } from './validate.ts';
import { estimateUsage, extractJson, looksRateLimited, weighted } from './parse-util.ts';
import type { AgentAdapter, AgentCall, AgentResult, Invocation, RawRun, Usage } from './types.ts';

const MAX_RAW = 64 * 1024;
/** How a call begins its error when the project's token limit stopped it; the work waits, nothing has failed. */
export const PROJECT_LIMIT = 'project token limit';

/** Looks at what a running call has used. */
export interface Meter { read: (stdout: string) => Usage | undefined; family: string; max?: number; everyMs?: number }

function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

export function execInvocation(inv: Invocation, cwd: string, env: Record<string, string>, timeoutMs: number, brake?: { max: number; toolUse: (line: string) => string | undefined }, meter?: Meter): Promise<RawRun> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(inv.command, inv.args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let braked: string | undefined;
    let partial = '';
    const used = new Set<string>();
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      stdout += d;
      if (!brake || braked) return;
      const lines = (partial + d).split('\n');
      partial = lines.pop()!;
      for (const l of lines) {
        const id = brake.toolUse(l);
        if (id !== undefined) used.add(id);
      }
      if (used.size > brake.max) {
        braked = `stopped: more than ${brake.max} tool use(s); the agent was exploring instead of answering`;
        stop();
      }
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
    const spent = (): Usage | undefined => {
      try {
        return meter?.read(stdout);
      } catch {
        return undefined; // a log that cannot be read stops nothing
      }
    };
    const watch = meter?.max === undefined ? undefined : setInterval(() => {
      const u = braked || timedOut ? undefined : spent();
      if (!u || weighted(meter.family, u) <= meter.max!) return;
      braked = `${PROJECT_LIMIT}: this call had used ${Math.round(weighted(meter.family, u))} tokens and only ${Math.round(meter.max!)} were left, so it was stopped; what it wrote is kept. Raise it: limit --repo <dir> +500k`;
      stop();
    }, meter.everyMs ?? 5_000);
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watch);
      if (graceTimer) clearTimeout(graceTimer);
      let outputFileText: string | undefined;
      if (inv.outputFile && existsSync(inv.outputFile)) outputFileText = readFileSync(inv.outputFile, 'utf8');
      const u = braked || timedOut ? spent() : undefined;
      resolve({ stdout, stderr, exitCode: code, timedOut, braked, ...(u ? { spent: u } : {}), durationMs: Date.now() - started, outputFileText });
    };
    const stop = (): void => {
      if (child.pid) killTree(child.pid);
      // A descendant may outlive the root and hold the pipes open, so 'close' never fires.
      // Never wait past a short grace period: drop the pipes and report the timeout.
      graceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        stderr += '\n[proofmill] pipes still open after kill; abandoned';
        settle(null);
      }, 5_000);
    };
    const timer = setTimeout(() => {
      if (braked) return; // already being stopped
      timedOut = true;
      stop();
    }, timeoutMs);
    child.on('error', (err) => {
      stderr += `\n[spawn error] ${err.message}`;
    });
    child.on('close', (code) => settle(code));
    child.stdin.on('error', () => { /* process may exit before reading stdin */ });
    if (inv.stdin !== undefined) child.stdin.end(inv.stdin, 'utf8');
    else child.stdin.end();
  });
}

export async function runAgent(adapter: AgentAdapter, call: AgentCall): Promise<AgentResult> {
  if (call.mode === 'read' && adapter.readOnlyEnforced === false && !call.disposableCwd) {
    return {
      agentId: adapter.id, ok: false, output: undefined, text: '', usage: { estimated: true }, durationMs: 0,
      exitCode: null, timedOut: false, rateLimited: false, rawStdout: '', rawStderr: '',
      error: `${adapter.id} does not enforce read-only; read calls need a disposable working copy`,
    };
  }
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), `proofmill-${adapter.id}-`));
  try {
    const inv = adapter.build(call, tmpDir);
    const env = buildAgentEnv({
      passthrough: adapter.envPassthrough,
      fixed: { ...agentGitEnv(), ...adapter.fixedEnv, ...(inv.env ?? {}) },
    });
    // A disposable copy is thrown away after the call, so a stray write there harms nothing.
    const before = call.mode === 'read' && !call.disposableCwd ? snapshot(call.cwd) : undefined;
    const brake = call.maxToolCalls !== undefined && adapter.toolUse ? { max: call.maxToolCalls, toolUse: (l: string) => adapter.toolUse!(l) } : undefined;
    const read = adapter.meter?.(call);
    const run = await execInvocation(inv, call.cwd, env, call.timeoutMs, brake, read && { read, family: adapter.familyOf(call.model), max: call.maxTokens });
    const result = finish(adapter, call, run);
    if (before) {
      const changes = diffSnapshots(before, snapshot(call.cwd));
      if (changes.length) {
        return { ...result, ok: false, readOnlyViolation: changes, error: `read-only violation: ${changes.slice(0, 5).join(', ')}` };
      }
    }
    return result;
  } catch (err) {
    return {
      agentId: adapter.id, ok: false, output: undefined, text: '', usage: { estimated: true },
      durationMs: 0, exitCode: null, timedOut: false, rateLimited: false,
      error: (err as Error).message, rawStdout: '', rawStderr: '',
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Turns a raw process run into a checked result. Exported for tests with fake runs. */
export function finish(adapter: AgentAdapter, call: AgentCall, run: RawRun): AgentResult {
  const limits = adapter.limitsIn?.(run.stdout);
  const ranOn = adapter.ranOn?.(run.stdout);
  const base = {
    agentId: adapter.id,
    durationMs: run.durationMs,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    // Only a failed call can be rate limited; answer text that mentions quotas must not count.
    rateLimited: (run.timedOut || run.exitCode !== 0) && looksRateLimited(run.stderr, adapter.failureText?.(run.stdout) ?? run.stdout),
    rawStdout: run.stdout.slice(-MAX_RAW),
    rawStderr: run.stderr.slice(-MAX_RAW),
    ...(limits ? { limits } : {}),
    ...(ranOn ? { ranOn } : {}),
  };
  if (run.timedOut) {
    return { ...base, ok: false, output: undefined, text: '', usage: run.spent ?? { estimated: true }, error: `timed out after ${call.timeoutMs} ms` };
  }
  if (run.braked) return { ...base, ok: false, rateLimited: false, output: undefined, text: '', usage: run.spent ?? estimateUsage(call.prompt, run.stdout), error: run.braked };
  const parsed = adapter.parse(run, call);
  if (parsed.sessionId) Object.assign(base, { sessionId: parsed.sessionId });
  if (parsed.pictures) Object.assign(base, { pictures: parsed.pictures });
  const usage = parsed.usage.inputTokens === undefined ? estimateUsage(call.prompt, parsed.text) : parsed.usage;
  if (parsed.isError || run.exitCode !== 0) {
    const reason = parsed.errorMessage || parsed.text || run.stderr.trim().split(/\r?\n/).slice(-3).join(' ') || `exit code ${run.exitCode}`;
    return { ...base, ok: false, output: undefined, text: parsed.text, usage, error: reason.slice(0, 500) };
  }
  if (!call.schema) {
    return { ...base, ok: true, output: parsed.text, text: parsed.text, usage };
  }
  let value = parsed.structured;
  if (value === undefined) {
    try {
      value = extractJson(parsed.text);
    } catch (err) {
      return { ...base, ok: false, output: undefined, text: parsed.text, usage, error: `answer is not JSON: ${(err as Error).message}; got: ${JSON.stringify(parsed.text.slice(0, 300)) || '(empty)'}` };
    }
  }
  const errors = validate(value, call.schema);
  if (errors.length) {
    return { ...base, ok: false, output: value, text: parsed.text, usage, error: `schema: ${errors.slice(0, 5).join('; ')}` };
  }
  return { ...base, ok: true, output: value, text: parsed.text, usage };
}
