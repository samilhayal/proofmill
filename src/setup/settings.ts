// The owner's own choices, made once by `proofmill setup` and kept outside the repository: which
// accounts, who does which job, how much of each plan, which projects are off limits. Without this
// file the factory calls no model and touches no project.

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Family } from '../agents/types.ts';
import type { DailyCap } from '../budget/budget.ts';
import type { Policy } from '../router/policy.ts';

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
  /** Workers at the same time in `proofmill ekip`. */
  parallel: number;
  accounts: Account[];
  usage: Partial<Record<Family, Usage>>;
  /** Per account; an account that is not here has no daily cap. */
  caps: Record<string, DailyCap>;
  blockedProjects: string[];
  policy: Policy;
}

export class SettingsError extends Error {}

export function settingsPath(): string {
  if (process.env.PROOFMILL_SETTINGS) return process.env.PROOFMILL_SETTINGS;
  // A test that forgot its own settings must never read the owner's.
  if (process.env.NODE_TEST_CONTEXT) throw new SettingsError('a test needs its own settings: import test/own-settings.ts');
  return path.join(os.homedir(), '.proofmill', 'settings.json');
}

export const hasSettings = (): boolean => existsSync(settingsPath());

/** Throws when there is no usable file: nothing runs on guessed settings. */
export function readSettings(file = settingsPath()): Settings {
  if (!existsSync(file)) throw new SettingsError('kurulum yapılmamış; önce çalıştır: node setup.mjs');
  let s: Settings;
  try {
    s = JSON.parse(readFileSync(file, 'utf8')) as Settings;
  } catch (e) {
    throw new SettingsError(`ayar dosyası okunamıyor (${file}): ${(e as Error).message}`);
  }
  if (s?.version !== 1 || !Array.isArray(s.accounts) || !s.policy?.roles || !s.caps) throw new SettingsError(`ayar dosyası eksik (${file}); yeniden kur: node setup.mjs`);
  if (!Array.isArray(s.blockedProjects) || s.blockedProjects.some((p) => typeof p !== 'string' || !p.trim())) {
    throw new SettingsError(`${file}: blockedProjects bir ad listesi olmalı`);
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
