// Skill library. The engine, not the model, decides which skill goes to which
// step. Skill text is data: nothing inside it is executed by the engine.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateTokens, fitToBudget } from './compress.ts';

export interface RepoPin {
  repo: string;
  sha: string;
  license: string;
}

export interface SkillEntry {
  id: string;
  source: string;
  path: string;
  steps: string[];
  families?: string[];
}

export interface Registry {
  repos: Record<string, RepoPin>;
  skills: SkillEntry[];
}

export interface CachedSkill {
  repo: string;
  sha: string;
}

export const MAX_SKILLS_PER_CALL = 2;
export const MAX_SKILL_TOKENS_PER_CALL = 2000;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** One cache for every project: a task in another repository gets the same method notes. */
export const SKILL_CACHE = path.join(ROOT, '.proofmill', 'skills-cache');
export const DEFAULT_REGISTRY = path.join(ROOT, 'skills', 'registry.json');

export function loadRegistry(file = DEFAULT_REGISTRY): Registry {
  const reg = JSON.parse(readFileSync(file, 'utf8')) as Registry;
  for (const s of reg.skills) {
    if (!reg.repos[s.source]) throw new Error(`skill ${s.id}: unknown source ${s.source}`);
    if (!/^[0-9a-f]{40}$/.test(reg.repos[s.source].sha)) throw new Error(`source ${s.source}: sha must be a full commit`);
  }
  return reg;
}

export type Fetcher = (repo: string, sha: string, filePath: string) => string | Promise<string>;

/** Downloads one public file at a pinned commit. */
export const githubFetch: Fetcher = async (repo, sha, filePath) => {
  const r = await fetch(`https://raw.githubusercontent.com/${repo}/${sha}/${filePath}`, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${repo}/${filePath}@${sha.slice(0, 7)}: HTTP ${r.status}`);
  return r.text();
};

/**
 * Pulls every registered skill into the cache once. Skips skills whose cache
 * already matches the pinned commit, so a second sync makes no network calls.
 */
export async function syncSkills(cacheDir: string, reg: Registry, get: Fetcher = githubFetch): Promise<{ synced: string[]; skipped: string[]; failed: string[] }> {
  const result = { synced: [] as string[], skipped: [] as string[], failed: [] as string[] };
  for (const s of reg.skills) {
    const pin = reg.repos[s.source];
    const dir = path.join(cacheDir, s.id);
    const metaFile = path.join(dir, 'meta.json');
    if (existsSync(metaFile)) {
      const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as CachedSkill;
      if (meta.sha === pin.sha && meta.repo === pin.repo) {
        result.skipped.push(s.id);
        continue;
      }
    }
    try {
      const raw = await get(pin.repo, pin.sha, s.path);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'raw.md'), raw);
      const meta: CachedSkill = { repo: pin.repo, sha: pin.sha };
      writeFileSync(metaFile, JSON.stringify(meta, null, 2));
      result.synced.push(s.id);
    } catch (err) {
      result.failed.push(`${s.id}: ${(err as Error).message}`);
    }
  }
  return result;
}

export function readCached(cacheDir: string, id: string): { meta: CachedSkill; text: string } | undefined {
  const dir = path.join(cacheDir, id);
  if (!existsSync(path.join(dir, 'meta.json'))) return undefined;
  return {
    meta: JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')) as CachedSkill,
    text: readFileSync(path.join(dir, 'raw.md'), 'utf8'),
  };
}

export interface SelectedSkill {
  id: string;
  text: string;
  tokens: number;
  truncated: boolean;
}

/**
 * Picks skills for one step: shortest first, at most MAX_SKILLS_PER_CALL, total within
 * MAX_SKILL_TOKENS_PER_CALL.
 */
export function selectSkills(
  reg: Registry,
  cacheDir: string,
  step: string,
  opts: { family?: string; maxSkills?: number; maxTokens?: number } = {},
): SelectedSkill[] {
  const maxSkills = opts.maxSkills ?? MAX_SKILLS_PER_CALL;
  let budget = opts.maxTokens ?? MAX_SKILL_TOKENS_PER_CALL;
  const candidates = reg.skills
    .filter((s) => s.steps.includes(step))
    .filter((s) => !s.families || !opts.family || s.families.includes(opts.family))
    .map((s) => ({ s, c: readCached(cacheDir, s.id) }))
    // A cache entry from another commit is stale: never send it; `skills sync` refreshes it.
    .filter(({ s, c }) => c !== undefined && c.meta.sha === reg.repos[s.source].sha && c.meta.repo === reg.repos[s.source].repo)
    .map(({ s, c }) => ({ id: s.id, text: c!.text }))
    .sort((a, b) => a.text.length - b.text.length);

  const picked: SelectedSkill[] = [];
  for (const c of candidates) {
    if (picked.length >= maxSkills || budget <= 100) break;
    const share = Math.floor(budget / (maxSkills - picked.length));
    const fit = fitToBudget(c.text, share);
    const tokens = estimateTokens(fit.text);
    picked.push({ id: c.id, text: fit.text, tokens, truncated: fit.truncated });
    budget -= tokens;
  }
  return picked;
}
