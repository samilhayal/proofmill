// Budget rules.
// The hard limits are the number of CLI calls and, when the owner set one, the project's tokens.

import { PROJECT_LIMIT } from '../agents/run.ts';
import type { Risk, SpendKind, Store } from '../store/db.ts';

export { PROJECT_LIMIT };

/** Includes the tests-first call, the answer to its critic, one test correction and one test dispute (small, tool-free calls). */
export const TASK_BUDGET: Record<Risk, number> = { low: 6, medium: 15, high: 19 };
/**
 * Calls set aside for judging before work starts. Medium: a review, its retry, and a second model on what it
 * could not prove. High: the critic of the tests, two reviews and a retry of both as well.
 */
export const VERIFY_RESERVE: Record<Risk, number> = { low: 2, medium: 5, high: 7 };
export const MODE_BUDGET = { quickFix: 4, feature: 20 } as const;
/** Share of a task's token cap after which the models stop arguing: the rest is for the work itself. */
export const TALK_UNTIL = 0.6;
export const CALL_TIMEOUT_MS: Record<Risk, number> = { low: 10 * 60_000, medium: 20 * 60_000, high: 30 * 60_000 };
export const WARN_AT = 0.8;
/** Model tokens (in + out) one task may spend before the engine stops and asks (measurement round 1). */
export const TASK_TOKEN_CAP: Record<Risk, number> = { low: 200_000, medium: 350_000, high: 600_000 };

export interface SpendDecision {
  ok: boolean;
  reason?: string;
  /** True once the run or task has used WARN_AT of its calls. */
  warn: boolean;
}

export interface TaskBudgetState {
  limit: number;
  reserve: number;
  produceUsed: number;
  verifyUsed: number;
  produceLeft: number;
  verifyLeft: number;
}

export function taskBudget(store: Store, taskId: number): TaskBudgetState {
  const t = store.task(taskId);
  const produceUsed = store.countCalls({ taskId, kind: 'produce' });
  const verifyUsed = store.countCalls({ taskId, kind: 'verify' });
  const produceCap = t.budget_calls - t.verify_reserve;
  // Verification may use its reserve plus whatever production left unused.
  const totalLeft = Math.max(0, t.budget_calls - produceUsed - verifyUsed);
  const produceLeft = Math.min(Math.max(0, produceCap - produceUsed), totalLeft);
  const verifyLeft = totalLeft;
  return { limit: t.budget_calls, reserve: t.verify_reserve, produceUsed, verifyUsed, produceLeft, verifyLeft };
}

/**
 * May one more call of `kind` run? Production can never eat the verification reserve; when
 * production runs out the task stops producing but can still be verified.
 */
export function checkSpend(store: Store, ctx: { runId: number; taskId?: number; kind: SpendKind; promptChars?: number }): SpendDecision {
  const room = checkTokenLimit(store, ctx.kind, ctx.promptChars);
  if (!room.ok) return room;
  const runLimit = store.runBudget(ctx.runId);
  const runUsed = store.countCalls({ runId: ctx.runId });
  let warn = runUsed + 1 >= Math.ceil(runLimit * WARN_AT);
  if (runUsed >= runLimit) return { ok: false, reason: `run budget exhausted (${runUsed}/${runLimit} calls)`, warn: true };

  if (ctx.taskId === undefined) return { ok: true, warn };
  const b = taskBudget(store, ctx.taskId);
  warn ||= b.produceUsed + b.verifyUsed + 1 >= Math.ceil(b.limit * WARN_AT);
  if (ctx.kind === 'produce' && b.produceLeft === 0) {
    return { ok: false, reason: `production budget exhausted (${b.produceUsed}/${b.limit - b.reserve}); verification reserve kept`, warn: true };
  }
  if (ctx.kind === 'verify' && b.verifyLeft === 0) {
    return { ok: false, reason: `task budget exhausted (${b.limit} calls)`, warn: true };
  }
  return { ok: true, warn };
}


/**
 * The project's limit is kept before a call starts: the call has to fit by what such calls usually cost
 * here. One that costs more is stopped on its way (`tokensLeft`), except on agy, which tells only at its end.
 */
export function checkTokenLimit(store: Store, kind: SpendKind, promptChars = 0): SpendDecision {
  const l = store.tokenLimit();
  if (!l) return { ok: true, warn: false };
  const next = Math.max(store.usualCost(kind), Math.round(promptChars / 4));
  const total = l.used + l.running + next;
  if (total > l.tokens) return { ok: false, warn: true, reason: `${PROJECT_LIMIT}: ${l.used} of ${l.tokens} used${l.running ? `, ${l.running} still running` : ''}, the next call needs about ${next}; raise it: limit --repo <dir> +500k` };
  return { ok: true, warn: total >= l.tokens * WARN_AT };
}

/** What one more call may use at most, or undefined without a limit. Ask before the call is reserved. */
export function tokensLeft(store: Store): number | undefined {
  const l = store.tokenLimit();
  return l && Math.max(0, l.tokens - l.used - l.running);
}

// ── Daily caps ───────────────────────────────────────────────────────────────
// A subscription also serves its owner (Claude runs the chat itself), so an account can have a daily
// cap on the factory's own calls. Near it, policy rungs on that account are skipped (the role falls
// back to its next rung) rather than the work stopping; gatedCall still refuses as the last line.

export interface DailyCap {
  dailyCalls: number;
  dailyTokens: number;
}

/** What each usage level of `proofmill setup` allows. `normal` was sized for Claude Pro reviewing with Sonnet. */
export const LEVEL_CAP: Record<'koru' | 'normal' | 'bol', DailyCap | undefined> = {
  koru: { dailyCalls: 10, dailyTokens: 400_000 },
  normal: { dailyCalls: 40, dailyTokens: 1_500_000 },
  bol: undefined,
};

export function localMidnightUtc(now: Date): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

export function checkDailyCap(usage: Pick<Store, 'agentUsageSince'>, agentId: string, cap: DailyCap | undefined, now = new Date()): SpendDecision {
  if (!cap) return { ok: true, warn: false };
  const used = usage.agentUsageSince(agentId, localMidnightUtc(now));
  if (used.calls >= cap.dailyCalls) return { ok: false, reason: `${agentId} daily call cap reached (${used.calls}/${cap.dailyCalls})`, warn: true };
  if (used.tokens >= cap.dailyTokens) return { ok: false, reason: `${agentId} daily token cap reached (${used.tokens}/${cap.dailyTokens})`, warn: true };
  return { ok: true, warn: used.calls + 1 >= Math.ceil(cap.dailyCalls * WARN_AT) };
}

// ── Token alarm ──────────────────────────────────────────────────────────────
// Fixed prompt overhead each CLI adds before our text (measured 2026-12-19: codex ~22k with
// user config, agy ~17k). Updated from measurements. A call whose input exceeds
// ALARM_FACTOR × (our prompt + overhead) explored on its own and is flagged in the report.

export const overheadTokens = (agentId: string): number => (agentId.startsWith('codex') ? 22_000 : agentId === 'agy' ? 17_000 : agentId === 'claude' ? 15_000 : 20_000);
export const ALARM_FACTOR = 3;

export function tokenAlarm(agentId: string, promptTokens: number, actualInput: number | undefined): string | undefined {
  if (actualInput === undefined) return undefined;
  const expected = promptTokens + overheadTokens(agentId);
  if (actualInput <= expected * ALARM_FACTOR) return undefined;
  return `input ${actualInput} tokens is ${(actualInput / expected).toFixed(1)}x the expected ${expected}: the agent explored beyond the pack`;
}
