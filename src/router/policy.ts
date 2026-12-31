// Model policy: the owner's choices from `proofmill setup` (~/.proofmill/settings.json). Every real
// model call is resolved from a role here; nothing picks an account, model or effort ad hoc. An
// unapproved policy refuses every role.

import { readSettings, type Usage } from '../setup/settings.ts';
import type { Store } from '../store/db.ts';
import { usedNow, type LimitReading, type UsageSource } from '../store/ledger.ts';

export interface Rung {
  agent: string;
  model: string;
  effort?: string;
  /** The owner chose this model for this one job although it is banned or over the ceiling. */
  allowed?: true;
}

export interface Role {
  use: Rung[];
  why: string;
  /** The options are about equally good: usage shares decide who goes first. */
  share?: boolean;
}

export interface Pool {
  accounts: string[];
  cooldownHours: number;
}

export interface Policy {
  approved: boolean;
  /** Only one membership on this machine: its models check each other in fresh sessions. */
  oneFamily?: boolean;
  pools: Record<string, Pool>;
  roles: Record<string, Role>;
}

export interface Resolved {
  role: string;
  rung: number;
  agentId: string;
  model: string;
  effort?: string;
  /** The family rule could not be kept (one family only). */
  sameFamily?: boolean;
  /** Human-readable reason, shown in every call report. */
  why: string;
}

/** Roles, models and accounts the owner chose in `proofmill setup`. */
export const loadPolicy = (): Policy => checkPolicy(readSettings().policy);

export function checkPolicy(p: Policy): Policy {
  for (const [name, role] of Object.entries(p.roles)) {
    if (!role.use.length) throw new Error(`role ${name} has no rungs`);
    if (role.use[0].effort === 'high' || role.use[0].effort === 'xhigh') {
      throw new Error(`role ${name}: high effort may not be the first rung`);
    }
    for (const r of role.use) if (r.agent.startsWith('pool:') && !p.pools[r.agent.slice(5)]) throw new Error(`role ${name}: unknown pool ${r.agent}`);
  }
  return p;
}

const LEVEL_WEIGHT = { koru: 10, normal: 30, bol: 60 } as const;
export const usageWeight = (u: Usage | undefined): number => (typeof u === 'number' ? u : LEVEL_WEIGHT[u ?? 'normal']);

/**
 * For roles whose options are about equally good, the family that is furthest behind its share
 * (tokens of the last 7 days against its weight) goes first. Done once per run, so a rung keeps its
 * number while a task goes on. Tests, reviews and hard production keep their order: quality first.
 */
export function balance(policy: Policy, usage: UsageSource, weights: Partial<Record<string, Usage>>, familyOf: (agentId: string, model: string) => string, now = new Date()): Policy {
  const since = utc(new Date(now.getTime() - 7 * 24 * 3600_000));
  const accounts = (r: Rung) => (r.agent.startsWith('pool:') ? policy.pools[r.agent.slice(5)].accounts : [r.agent]);
  const family = (r: Rung) => familyOf(accounts(r)[0], r.model);
  const byFamily = new Map<string, Set<string>>();
  for (const role of Object.values(policy.roles)) for (const r of role.use) byFamily.set(family(r), new Set([...(byFamily.get(family(r)) ?? []), ...accounts(r)]));
  const load = new Map([...byFamily].map(([f, ids]) => [f, [...ids].reduce((n, id) => n + usage.agentUsageSince(id, since).tokens, 0) / usageWeight(weights[f])]));
  // A protected family stays last whatever its load.
  const order = (r: Rung) => (weights[family(r)] === 'koru' ? Infinity : load.get(family(r))!);
  const sorted = (use: Rung[]) => use.map((r, i) => ({ r, i, o: order(r) })).sort((a, b) => (a.o === b.o ? 0 : a.o - b.o) || a.i - b.i).map((x) => x.r);
  return { ...policy, roles: Object.fromEntries(Object.entries(policy.roles).map(([k, r]) => [k, r.share ? { ...r, use: sorted(r.use) } : r])) };
}

function utc(d: Date): string {
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Picks the pool account with the most headroom: fewest tokens in the last 5h, then last 7d.
 * An account that hit a rate limit inside the cooldown is skipped. Returns undefined when all are blocked.
 */
export function pickAccount(
  usage: UsageSource,
  pool: Pool,
  now = new Date(),
  limits: (agentId: string) => LimitReading | undefined = () => undefined,
): { agentId: string; reason: string } | undefined {
  const h = (n: number) => utc(new Date(now.getTime() - n * 3600_000));
  const cooldownSince = h(pool.cooldownHours);
  const scored = pool.accounts
    .map((id) => {
      const l = limits(id);
      const p5 = usedNow(l?.primary, now);
      const p7 = usedNow(l?.secondary, now);
      // A real reading near the cap blocks the account like a recorded rate limit does.
      return { id, p5, p7, limited: full(l, now) || usage.rateLimitedSince(id, cooldownSince), t5h: usage.agentUsageSince(id, h(5)).tokens, t7d: usage.agentUsageSince(id, h(24 * 7)).tokens };
    })
    .filter((a) => !a.limited)
    // Accounts with a real reading come first (it includes use outside the factory); an unknown
    // reading is not treated as empty. Then lowest real use, then factory tokens.
    .sort((a, b) => Number(a.p5 === undefined) - Number(b.p5 === undefined) || (a.p5 ?? 0) - (b.p5 ?? 0) || (a.p7 ?? 0) - (b.p7 ?? 0) || a.t5h - b.t5h || a.t7d - b.t7d);
  if (!scored.length) return undefined;
  const best = scored[0];
  const pct = best.p5 === undefined ? '' : `, limit 5h ${best.p5}% · 7d ${best.p7 ?? '?'}%`;
  return { agentId: best.id, reason: `pool pick ${best.id} (5h ${best.t5h} tok, 7d ${best.t7d} tok${pct})` };
}

/** No room left in one of the account's own windows. */
export const full = (l: LimitReading | undefined, now = new Date()): boolean => (usedNow(l?.primary, now) ?? 0) >= PRIMARY_FULL || (usedNow(l?.secondary, now) ?? 0) >= SECONDARY_FULL;
/** When the windows that are full now have opened again (ms); undefined when none is full. */
export const opensAgain = (l: LimitReading | undefined, now = new Date()): number | undefined => {
  const at = [(usedNow(l?.primary, now) ?? 0) >= PRIMARY_FULL && l!.primary!.resetsAt, (usedNow(l?.secondary, now) ?? 0) >= SECONDARY_FULL && l!.secondary!.resetsAt].filter((x) => x !== false);
  return at.length ? Math.max(...at) * 1000 : undefined;
};
/** Nearly used up: another account that does the job equally well goes first. */
export const tight = (l: LimitReading | undefined, now = new Date()): boolean => (usedNow(l?.primary, now) ?? 0) >= TIGHT || (usedNow(l?.secondary, now) ?? 0) >= TIGHT;
const TIGHT = 80;

/** Percent of a window at which an account is treated as full. */
export const PRIMARY_FULL = 95;
export const SECONDARY_FULL = 98;

export class PolicyError extends Error {}

/**
 * Role → concrete call settings. `attempt` 0 is the first rung; each failed attempt may move
 * one rung down. `avoidFamily` enforces cross-family review.
 */
export function resolveRole(
  policy: Policy,
  store: Store,
  role: string,
  opts: {
    attempt?: number;
    taskId?: number;
    stepKey?: string;
    avoidFamily?: string | string[];
    /** A second opinion comes from another model, also when one family does everything. */
    notModel?: string;
    familyOf?: (agentId: string, model: string) => string;
    now?: Date;
    /** Usage for account balancing; the shared ledger in real runs, the store otherwise. */
    usage?: UsageSource;
    /** Real rate-limit readings per account (codex session logs). */
    limits?: (agentId: string) => LimitReading | undefined;
    /** Left out of this pick: the free preflight failed, the daily cap is used up, or this model hit its limit. */
    broken?: (agentId: string, model: string) => boolean;
  } = {},
): Resolved {
  if (!policy.approved) throw new PolicyError('model policy is not approved; run setup');
  const r = policy.roles[role];
  if (!r) throw new PolicyError(`no model for "${role}"; run setup to give this job to one`);
  const attempt = opts.attempt ?? 0;
  if (attempt >= r.use.length) throw new PolicyError(`role "${role}" has no rung ${attempt + 1}; escalation needs the owner`);
  if (attempt > 0) {
    // A caller-supplied number is not evidence: only recorded failed calls of this step allow it.
    if (opts.taskId === undefined || !opts.stepKey) throw new PolicyError('escalation needs a task and step with recorded failures');
    const failed = store.failedAttempts(opts.taskId, opts.stepKey);
    if (failed < attempt) throw new PolicyError(`escalation to rung ${attempt + 1} needs ${attempt} failed attempt(s) of step ${opts.stepKey}; found ${failed}`);
  }

  const from = (avoid: string[]): Resolved | undefined => {
    for (let i = attempt; i < r.use.length; i++) {
      const rung = r.use[i];
      if (rung.model === opts.notModel) continue;
      let agentId = rung.agent;
      let poolNote = '';
      if (agentId.startsWith('pool:')) {
        const pool = policy.pools[agentId.slice(5)];
        const usable = { ...pool, accounts: pool.accounts.filter((a) => !opts.broken?.(a, rung.model)) };
        const pick = pickAccount(opts.usage ?? store, usable, opts.now, opts.limits);
        if (!pick) continue; // every account in the pool is rate-limited; try the next rung
        agentId = pick.agentId;
        poolNote = `; ${pick.reason}`;
      }
      if (opts.broken?.(agentId, rung.model)) continue;
      if (opts.familyOf && avoid.includes(opts.familyOf(agentId, rung.model))) continue;
      return {
        role, rung: i, agentId, model: rung.model, effort: rung.effort,
        why: `role ${role} rung ${i + 1}/${r.use.length}: ${r.why}${poolNote}`,
      };
    }
    return undefined;
  };
  const avoid = [opts.avoidFamily ?? []].flat();
  const best = from(avoid);
  if (best) return best;
  const own = policy.oneFamily && avoid.length ? from([]) : undefined;
  if (own) return { ...own, sameFamily: true, why: `${own.why}; same family as the writer, in a fresh session: the only membership here` };
  throw new PolicyError(`role "${role}": no usable model from choice ${attempt + 1} (rate limits, daily caps or the rule that nobody checks their own work)`);
}
