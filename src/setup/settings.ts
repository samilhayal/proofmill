// The owner's own choices, made once by `proofmill setup` and kept outside the repository: which
// accounts, who does which job, how much of each plan, which projects are off limits. Without this
// file the factory calls no model and touches no project.

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Family } from '../agents/types.ts';
import type { DailyCap } from '../router/budget.ts';
import type { Policy } from '../router/policy.ts';
import { looser, within } from '../router/limits.ts';

export interface Account {
  id: string;
  cli: 'claude' | 'codex' | 'agy';
  /** Codex keeps one folder per ChatGPT account. */
  home?: string;
}

/** koru: only when nobody else can. normal: with a daily cap. bol: first choice, no cap. A number is a share of its own. */
export type Usage = 'koru' | 'normal' | 'bol' | number;

export interface Answers {
  /** Account ids; an extra codex account is used only when named here. */
  use?: string[];
  usage?: Partial<Record<Family, Usage>>;
  /**
   * Job → "family", "family:model" or "family:model*3" (three of them at once). Several voices for
   * the idea are joined with "+". For the code, "sohbet" is the model the owner talks to.
   */
  set?: Record<string, string>;
  /** Names of projects the factory must refuse. */
  block?: string[];
  /** Models that are never used: any whose name holds one of these words. */
  ban?: string[];
  /** "model" or "model:effort": nothing stronger works without the owner's yes. */
  ceiling?: string;
  /** Job → a model over the limits that the owner chose for that job alone, on the page and after a warning. */
  allow?: Record<string, string>;
  /** Who takes over when the first choice is full, in order: "family" or "family:model". */
  backup?: string[];
}

export interface Settings {
  version: 1;
  savedAt: string;
  /** Kept as given, so a later setup starts from them. */
  answers: Answers;
  /** The family the owner talks to; it leads the work and starts everybody else. */
  chat: Family;
  /** Who writes one part of the code: the chat itself, or a worker the factory starts. */
  writer: 'sohbet' | 'isci';
  /** Workers at the same time in `proofmill team`. */
  parallel: number;
  accounts: Account[];
  usage: Partial<Record<Family, Usage>>;
  /** Per account; an account that is not here has no daily cap. */
  caps: Record<string, DailyCap>;
  blockedProjects: string[];
  policy: Policy;
}

export class SettingsError extends Error {}

/** The command that sets up, whole: it works from any folder. */
export const SETUP = `node "${path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'setup.mjs')}"`;

export function settingsPath(): string {
  if (process.env.PROOFMILL_SETTINGS) return process.env.PROOFMILL_SETTINGS;
  // A test that forgot its own settings must never read the owner's.
  if (process.env.NODE_TEST_CONTEXT) throw new SettingsError('a test needs its own settings: import test/own-settings.ts');
  return path.join(os.homedir(), '.proofmill', 'settings.json');
}

/** Who writes work of this risk: a model named for critical work writes it itself. */
export function writerFor(s: Pick<Settings, 'writer' | 'answers'>, risk: string): Settings['writer'] {
  const named = risk === 'high' ? s.answers?.set?.kritik : undefined;
  return named ? (named === 'sohbet' ? 'sohbet' : 'isci') : s.writer;
}

export const hasSettings = (): boolean => existsSync(settingsPath());

/** Throws when there is no usable file: nothing runs on guessed settings. */
export function readSettings(file = settingsPath()): Settings {
  if (!existsSync(file)) throw new SettingsError(`not set up yet; run first: ${SETUP}`);
  let s: Settings;
  try {
    s = JSON.parse(readFileSync(file, 'utf8')) as Settings;
  } catch (e) {
    throw new SettingsError(`the settings file cannot be read (${file}): ${(e as Error).message}`);
  }
  if (s?.version !== 1 || !Array.isArray(s.accounts) || !s.policy?.roles || !s.caps) throw new SettingsError(`the settings file is incomplete (${file}); set up again: ${SETUP}`);
  if (!Array.isArray(s.blockedProjects) || s.blockedProjects.some((p) => typeof p !== 'string' || !p.trim())) {
    throw new SettingsError(`${file}: blockedProjects must be a list of names`);
  }
  return s;
}

/** Writes the settings; an earlier file is kept next to it. Returns the kept copy's path. */
export function writeSettings(s: Settings, file = settingsPath()): string | undefined {
  mkdirSync(path.dirname(file), { recursive: true });
  let kept: string | undefined;
  if (existsSync(file)) {
    kept = file.replace(/(\.json)?$/, `.${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    copyFileSync(file, kept);
  }
  // Written beside it and swapped in: a stop halfway never leaves the owner without settings.
  writeFileSync(`${file}.tmp`, `${JSON.stringify(s, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
  return kept;
}

// ── One project's own choice of models ──

/** Kept out of git: it names the owner's accounts. */
export const projectFile = (repo: string): string => path.join(repo, '.proofmill', 'modeller.json');

export interface ProjectModels {
  version: 1;
  savedAt: string;
  answers: Answers;
  /** The project has its own, lower ceiling; otherwise the one from setup holds, also when it changes later. */
  ownCeiling: boolean;
  writer: Settings['writer'];
  parallel: number;
  policy: Policy;
}

export function writeProjectModels(repo: string, s: Settings, base: Settings): string {
  const file = projectFile(repo);
  mkdirSync(path.dirname(file), { recursive: true });
  const p: ProjectModels = { version: 1, savedAt: s.savedAt, answers: s.answers, ownCeiling: s.answers.ceiling !== base.answers.ceiling, writer: s.writer, parallel: s.parallel, policy: s.policy };
  writeFileSync(`${file}.tmp`, `${JSON.stringify(p, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
  return file;
}

/**
 * The settings that hold for one project: its own table when its models were chosen at the start,
 * else the one from setup. Accounts, daily caps, blocked projects and banned models always come from
 * setup as it is now, and no table can hold a model the owner ruled out.
 */
export function settingsFor(repo?: string): Settings {
  const s = readSettings();
  const mine = { ban: s.answers?.ban, ceiling: s.answers?.ceiling };
  const file = repo && projectFile(repo);
  if (!file || !existsSync(file)) return { ...s, policy: within(s.policy, mine) };
  let p: ProjectModels;
  try {
    p = JSON.parse(readFileSync(file, 'utf8')) as ProjectModels;
  } catch (e) {
    throw new SettingsError(`the model choice of this project cannot be read (${file}): ${(e as Error).message}`);
  }
  if (p?.version !== 1 || !p.policy?.roles || !p.policy.pools || !p.answers) throw new SettingsError(`the model choice of this project is incomplete (${file}); choose again: models --repo <dir> --save`);
  const known = new Set(s.accounts.map((a) => a.id));
  const pools = Object.fromEntries(Object.entries(p.policy.pools).map(([k, v]) => [k, { ...v, accounts: v.accounts.filter((a) => known.has(a)) }]));
  const there = (agent: string) => (agent.startsWith('pool:') ? !!pools[agent.slice(5)]?.accounts.length : known.has(agent));
  const roles = Object.fromEntries(Object.entries(p.policy.roles).map(([k, r]) => [k, { ...r, use: r.use.filter((u) => there(u.agent)) }]).filter(([, r]) => (r as { use: unknown[] }).use.length)) as Policy['roles'];
  const own = { ban: p.answers.ban, ceiling: p.ownCeiling ? p.answers.ceiling : undefined };
  const answers = { ...p.answers, ban: [...new Set([...(mine.ban ?? []), ...(own.ban ?? [])])], ceiling: looser(own.ceiling, mine.ceiling) ? mine.ceiling : own.ceiling };
  return { ...s, answers, writer: p.writer, parallel: p.parallel, policy: within({ ...p.policy, pools, roles }, mine, own) };
}
