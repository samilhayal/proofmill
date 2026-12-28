// What is on this machine: which supported CLIs, signed in or not, which models each offers.
// Only the CLIs' own status and list commands are used: no model is called, nothing is installed,
// nobody is signed in. Credential files are never read.

import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adapterOf } from '../agents/registry.ts';
import { findOnPath, resolveLauncher } from '../agents/resolve.ts';
import { execInvocation } from '../agents/run.ts';
import type { Family } from '../agents/types.ts';
import { preflight, type Preflight } from '../capability/preflight.ts';
import { buildAgentEnv } from '../security/env.ts';
import type { Account } from './settings.ts';

export interface Found extends Account {
  family: Family;
  installed: boolean;
  signedIn: boolean;
  plan?: string;
  models: string[];
  /** A second codex folder: it may belong to someone else, so it is never used unasked. */
  extra?: boolean;
  /** Whether a command could run and write a file in the account's own sandbox. */
  works?: Preflight;
}

export const FAMILY_OF: Record<Account['cli'], Family> = { claude: 'claude', codex: 'gpt', agy: 'gemini' };

const TIMEOUT_MS = 40_000;

async function ask(a: Account, args: string[]): Promise<{ ok: boolean; out: string }> {
  const adapter = adapterOf(a);
  const l = resolveLauncher(a.cli);
  const r = await execInvocation({ command: l.command, args: [...l.prefix, ...args] }, os.homedir(), buildAgentEnv({ passthrough: adapter.envPassthrough, fixed: adapter.fixedEnv }), TIMEOUT_MS);
  return { ok: r.exitCode === 0 && !r.timedOut, out: r.stdout };
}

/** Models a person can pick, in the CLI's own order (codex lists its newest first). */
export function codexModels(json: string): string[] {
  try {
    return (JSON.parse(json) as { models: { slug: string; visibility: string; priority: number }[] }).models
      .filter((m) => m.visibility === 'list').sort((a, b) => a.priority - b.priority).map((m) => m.slug);
  } catch {
    return [];
  }
}

/** `agy models` prints "id<TAB>name" lines. */
export const agyModels = (text: string): string[] => text.split(/\r?\n/).map((l) => /^([a-z0-9][\w.-]+)\t/.exec(l)?.[1] ?? '').filter((m) => m.startsWith('gemini'));

async function look(a: Account, extra: boolean): Promise<Found> {
  const f: Found = { ...a, family: FAMILY_OF[a.cli], installed: true, signedIn: false, models: [], ...(extra ? { extra } : {}) };
  try {
    resolveLauncher(a.cli);
  } catch {
    return { ...f, installed: false };
  }
  if (a.cli === 'claude') {
    try {
      const s = JSON.parse((await ask(a, ['auth', 'status'])).out) as { loggedIn?: boolean; subscriptionType?: string };
      // The CLI has no command that lists models; its own aliases follow the newest of each kind.
      return { ...f, signedIn: s.loggedIn === true, plan: s.subscriptionType, models: ['opus', 'sonnet', 'haiku'] };
    } catch {
      return f;
    }
  }
  if (a.cli === 'agy') {
    const models = agyModels((await ask(a, ['models'])).out);
    return { ...f, signedIn: models.length > 0, models };
  }
  if (!existsSync(a.home!)) return f;
  const [login, list] = await Promise.all([ask(a, ['login', 'status']), ask(a, ['debug', 'models'])]);
  return { ...f, signedIn: login.ok, models: codexModels(list.out) };
}

/** Codex folders besides ~/.codex that hold a sign-in. */
function extraCodexHomes(home: string): string[] {
  return readdirSync(home).filter((d) => /^\.codex-[\w-]+$/.test(d) && existsSync(path.join(home, d, 'auth.json')));
}

export async function detect(o: { home?: string; tryAccounts?: boolean; mayAsk?: boolean } = {}): Promise<Found[]> {
  const home = o.home ?? os.homedir();
  const accounts: [Account, boolean][] = [
    [{ id: 'claude', cli: 'claude' }, false],
    [{ id: 'codex', cli: 'codex', home: path.join(home, '.codex') }, false],
    ...extraCodexHomes(home).map((d): [Account, boolean] => [{ id: d.slice(1), cli: 'codex', home: path.join(home, d) }, true]),
    [{ id: 'agy', cli: 'agy' }, false],
  ];
  const found = await Promise.all(accounts.map(([a, extra]) => look(a, extra)));
  if (o.tryAccounts) await Promise.all(found.filter((f) => f.signedIn && f.cli === 'codex').map(async (f) => { f.works = await preflight(adapterOf(f), { mayAsk: o.mayAsk && !f.extra }); }));
  return found;
}

/** Coding CLIs that are installed but that the factory has no way to drive yet. */
export const unsupported = (): string[] => ['gemini', 'opencode', 'cursor-agent', 'copilot', 'qwen'].filter((c) => findOnPath(process.platform === 'win32' ? [`${c}.exe`, `${c}.cmd`] : [c]));
