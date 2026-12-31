// The one door every model call goes through: budget check → daily cap → run → record.
// Nothing in the engine calls runAgent directly.

import { checkDailyCap, checkSpend, tokensLeft, type DailyCap } from '../router/budget.ts';
import { runAgent } from '../agents/run.ts';
import type { AgentAdapter, AgentCall, AgentResult, RanOn } from '../agents/types.ts';
import type { SpendKind, Store } from '../store/db.ts';
import { openLedger, type Ledger } from '../store/ledger.ts';

export interface CallContext {
  store: Store;
  runId: number;
  taskId?: number;
  stepKey?: string;
  kind: SpendKind;
  /** The account's daily cap, when the owner set one. */
  cap?: DailyCap;
  /** Shared usage ledger; defaults to the machine-wide one. */
  ledger?: Ledger;
  /** Why the owner does not allow the model that worked, or undefined. */
  refused?: (ran: RanOn) => string | undefined;
  /** Injected for tests; defaults to the real runner. */
  run?: typeof runAgent;
}

export type GatedResult =
  | { status: 'ran'; result: AgentResult; warn: boolean }
  | { status: 'refused'; reason: string };

export async function gatedCall(ctx: CallContext, adapter: AgentAdapter, call: AgentCall): Promise<GatedResult> {
  const spend = checkSpend(ctx.store, { runId: ctx.runId, taskId: ctx.taskId, kind: ctx.kind, promptChars: call.prompt.length });
  if (!spend.ok) return { status: 'refused', reason: spend.reason ?? 'budget' };

  const left = tokensLeft(ctx.store);
  if (left !== undefined) call = { ...call, maxTokens: left };
  let warn = spend.warn;
  const ledger = ctx.ledger ?? openLedger();
  const entry = { agentId: adapter.id, model: call.model, project: call.cwd };
  // The cap counts every project's calls; check and record are one transaction.
  const g = ledger.startGuarded(entry, (u) => {
    const d = checkDailyCap(u, adapter.id, ctx.cap);
    warn ||= d.warn;
    return d;
  });
  if ('refused' in g) return { status: 'refused', reason: g.refused };
  const ledgerId = g.id;

  // Check and reservation run synchronously (no await between), so two concurrent calls
  // cannot both pass the same last budget slot; a crash leaves the reservation charged.
  const callId = ctx.store.reserveCall({
    runId: ctx.runId,
    taskId: ctx.taskId,
    stepKey: ctx.stepKey,
    kind: ctx.kind,
    agentId: adapter.id,
    family: adapter.familyOf(call.model),
    model: call.model,
  });
  let result: AgentResult;
  try {
    result = await (ctx.run ?? runAgent)(adapter, call);
  } catch (e) {
    ledger.complete(ledgerId, { ok: false, rateLimited: false });
    throw e;
  }
  const no = result.ranOn && ctx.refused?.(result.ranOn);
  // The answer is dropped, the tokens still count: they are spent.
  if (no) result = { ...result, ok: false, rateLimited: false, output: undefined, text: '', notAllowed: no, error: `asked for ${call.model}, but ${result.ranOn!.model}${result.ranOn!.effort ? ` ${result.ranOn!.effort}` : ''} worked: ${no}` };
  if (result.limits) ledger.noteLimits(adapter.id, result.limits);
  ledger.complete(ledgerId, {
    ok: result.ok,
    inputTokens: result.usage.inputTokens,
    cachedInputTokens: result.usage.cachedInputTokens,
    outputTokens: result.usage.outputTokens,
    rateLimited: result.rateLimited,
  });
  ctx.store.completeCall(callId, {
    ok: result.ok,
    inputTokens: result.usage.inputTokens,
    cachedInputTokens: result.usage.cachedInputTokens,
    outputTokens: result.usage.outputTokens,
    estimated: result.usage.estimated,
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    rateLimited: result.rateLimited,
    error: result.error,
    ranModel: result.ranOn?.model,
  });
  return { status: 'ran', result, warn };
}
