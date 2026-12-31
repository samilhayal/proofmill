// What the owner does not want used: banned models, and the highest model and effort that may work
// without asking. Kept apart from the job table, so a table edited by hand or made earlier obeys too.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Policy, Role, Rung } from './policy.ts';

export interface ModelLimits {
  /** Any model whose name holds one of these words, also one that comes out later. */
  ban?: string[];
  /** "model" or "model:effort"; compared by level across families, not by name. */
  ceiling?: string;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const LEVELS = ['light', 'everyday', 'strong'] as const;
const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'models.json');
let levels: Record<string, string[]> | undefined;

/** 0 light, 1 everyday, 2 strong. A model nobody has placed yet counts as strong: it needs the owner's yes. */
export function levelOf(model: string): number {
  levels ??= (JSON.parse(readFileSync(FILE, 'utf8')) as { levels: Record<string, string[]> }).levels;
  const is = (l: string) => (levels![l] ?? []).some((p) => new RegExp(p, 'i').test(model));
  const at = is('strong') ? -1 : LEVELS.findIndex(is);
  return at < 0 ? LEVELS.length - 1 : at;
}

/** Gemini's effort is the end of the model's name. */
const effortOf = (r: Pick<Rung, 'model' | 'effort'>) => EFFORTS.indexOf(r.effort ?? /-(low|medium|high|xhigh)$/.exec(r.model)?.[1] ?? '');

export function readCeiling(text: string): { model: string; effort?: string } {
  const [model, effort] = text.split(':');
  return { model, ...(effort ? { effort } : {}) };
}

/** Why this model may not be used, or undefined. */
export function refusal(l: ModelLimits, r: Pick<Rung, 'model' | 'effort' | 'allowed'>): string | undefined {
  if (r.allowed) return undefined;
  const word = (l.ban ?? []).find((w) => r.model.toLowerCase().includes(w.toLowerCase()));
  if (word) return `"${word}" yasak`;
  if (!l.ceiling) return undefined;
  const top = readCeiling(l.ceiling);
  if (levelOf(r.model) > levelOf(top.model)) return `üst sınırın (${l.ceiling}) üstünde`;
  // No effort named: the CLI would choose one itself, and nobody knows which.
  const effort = effortOf(r);
  return top.effort && (effort < 0 || effort > EFFORTS.indexOf(top.effort)) ? `üst sınırdan (${l.ceiling}) daha yüksek ya da belirsiz efor` : undefined;
}

const plain = (model: string) => model.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '').replace(/-\d{8}$/, '');

/** Whether the model that worked is the one that was asked for; "sonnet" stands for whichever sonnet is current. */
export function sameModel(asked: string, ran: string): boolean {
  const [a, r] = [plain(asked), plain(ran)];
  return a === r || (!/\d/.test(a) && r.split('-').includes(a));
}

/**
 * Why the model that really worked is not allowed, or undefined. A ban holds for its name whatever was
 * asked for. The ceiling is judged only by what the CLI said: an effort it does not name is not guessed.
 */
export function refusedAfter(l: ModelLimits, asked: Pick<Rung, 'model' | 'effort' | 'allowed'>, ran: { model: string; effort?: string }): string | undefined {
  const same = sameModel(asked.model, ran.model);
  // The owner's yes was for that model, not for whatever answers in its place.
  if (asked.allowed && same) return undefined;
  if (ran.effort && !isEffort(ran.effort)) ran = { model: ran.model };
  const effort = ran.effort ?? asked.effort ?? (effortOf(ran) < 0 ? 'low' : undefined);
  return refusal(same && !ran.effort ? { ban: l.ban } : l, { model: ran.model, ...(effort ? { effort } : {}) });
}

/** Whether ceiling `a` allows something that `b` does not. No ceiling allows everything. */
export function looser(a: string | undefined, b: string | undefined): boolean {
  if (!b) return false;
  if (!a) return true;
  const [x, y] = [readCeiling(a), readCeiling(b)];
  const effort = (e?: string) => (e ? EFFORTS.indexOf(e) : EFFORTS.length);
  return levelOf(x.model) > levelOf(y.model) || effort(x.effort) > effort(y.effort);
}

/** The policy without what is not allowed; a job left with nobody is refused when it is asked for. */
export function within(policy: Policy, ...limits: ModelLimits[]): Policy {
  const roles: Record<string, Role> = {};
  for (const [name, role] of Object.entries(policy.roles)) {
    const use = role.use.filter((r) => !limits.some((l) => refusal(l, r)));
    if (use.length) roles[name] = { ...role, use };
  }
  return { ...policy, roles };
}

/** Whether `a` thinks harder than `b`: a stronger kind of model, or the same kind with more effort. */
export function stronger(a: Pick<Rung, 'model' | 'effort'>, b: Pick<Rung, 'model' | 'effort'>): boolean {
  const [x, y] = [levelOf(a.model), levelOf(b.model)];
  return x > y || (x === y && a.model === b.model && effortOf(a) > effortOf(b));
}

export const isEffort = (e: string): boolean => EFFORTS.includes(e);
