// Is this account able to work at all? A tiny command runs in the same codex sandbox a paid call
// would use, and has to write a file. No model is called and no tokens are spent. The first real
// task burned 330k tokens on an account whose sandbox refused every command (2026-12-28).

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execInvocation } from '../agents/run.ts';
import { resolveLauncher } from '../agents/resolve.ts';
import type { AgentAdapter } from '../agents/types.ts';
import { buildAgentEnv } from '../security/env.ts';

export interface Preflight {
  ok: boolean;
  reason: string;
  /** Windows would ask for an administrator first; with `holder`, that would cut off another codex account. */
  needsAdmin?: { holder?: string };
}

const TIMEOUT_MS = 45_000;
/** Long enough for a person to read and answer the Windows permission window. */
const ADMIN_TIMEOUT_MS = 180_000;

/**
 * Codex's Windows sandbox runs commands as two machine-wide users. Creating them asks for an
 * administrator, and every codex folder that does so resets their passwords: the folder set up
 * before it stops working (seen 2026-12-28). Only file names and dates are looked at.
 */
export function sandboxWaits(home: string, platform = process.platform): Preflight['needsAdmin'] {
  if (platform !== 'win32') return undefined;
  const readyAt = (dir: string): number => {
    const users = path.join(dir, '.sandbox-secrets', 'sandbox_users.json');
    return existsSync(users) ? statSync(users).mtimeMs : 0;
  };
  const mine = readyAt(home);
  const parent = path.dirname(home);
  const others = readdirSync(parent).filter((d) => /^\.codex(-[\w-]+)?$/.test(d) && d !== path.basename(home)).map((d) => ({ holder: d.slice(1), at: readyAt(path.join(parent, d)) }));
  const newest = others.filter((o) => o.at > 0).sort((a, b) => b.at - a.at)[0];
  if (newest && newest.at > mine) return { holder: newest.holder };
  return mine ? undefined : {};
}

/** Never makes Windows ask for an administrator unless `mayAsk` says the owner expects it. */
export async function preflight(adapter: AgentAdapter, o: { mayAsk?: boolean; timeoutMs?: number } = {}): Promise<Preflight> {
  const timeoutMs = o.timeoutMs ?? (o.mayAsk ? ADMIN_TIMEOUT_MS : TIMEOUT_MS);
  let launcher;
  try {
    launcher = resolveLauncher(adapter.families.includes('gpt') ? 'codex' : adapter.id);
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
  const home = adapter.fixedEnv.CODEX_HOME;
  if (!home) return { ok: true, reason: 'program found (this CLI has no sandbox to try)' };
  if (!existsSync(path.join(home, 'auth.json'))) return { ok: false, reason: 'not signed in (no auth.json)' };
  const needsAdmin = sandboxWaits(home);
  if (needsAdmin && !o.mayAsk) {
    return { ok: false, needsAdmin, reason: needsAdmin.holder ? `the codex sandbox on this computer belongs to ${needsAdmin.holder}; only one codex account at a time can run commands` : 'the codex sandbox still needs a one-time administrator permission: node src/cli.ts doctor --izin' };
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), `proofmill-preflight-${adapter.id}-`));
  try {
    const script = "require('node:fs').writeFileSync('preflight.txt','ok')";
    const run = await execInvocation(
      {
        command: launcher.command,
        args: [...launcher.prefix, 'sandbox', ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="elevated"'] : []), '-c', 'sandbox_mode="workspace-write"', '--', process.execPath, '-e', script],
      },
      dir,
      buildAgentEnv({ passthrough: adapter.envPassthrough, fixed: adapter.fixedEnv }),
      timeoutMs,
    );
    const file = path.join(dir, 'preflight.txt');
    if (existsSync(file) && readFileSync(file, 'utf8') === 'ok') return { ok: true, reason: 'a sandboxed command ran and wrote a file' };
    const said = `${run.stderr}\n${run.stdout}`.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ').slice(0, 300);
    return { ok: false, reason: run.timedOut ? `the sandboxed command did not finish in ${timeoutMs / 1000}s; Windows may be showing a permission window for the codex sandbox${said ? `: ${said}` : ''}` : `the sandboxed command wrote nothing (exit ${run.exitCode})${said ? `: ${said}` : ''}` };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
}
