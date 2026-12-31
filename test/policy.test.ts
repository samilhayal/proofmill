// Model policy and codex load balancing. No model is called.

import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store/db.ts';
import { loadPolicy, pickAccount, resolveRole, PolicyError, type Policy } from '../src/router/policy.ts';

function storeWith(calls: { agent: string; tokens: number; limited?: boolean; hoursAgo?: number }[]): Store {
  const s = new Store(':memory:');
  const runId = s.createRun({ mode: 'x', title: 'x', budgetCalls: 99 });
  for (const c of calls) {
    s.completeCall(s.reserveCall({ runId, kind: 'produce', agentId: c.agent, family: 'gpt' }), { ok: !c.limited, inputTokens: c.tokens, estimated: false, durationMs: 1, timedOut: false, rateLimited: !!c.limited });
    if (c.hoursAgo) {
      const at = new Date(Date.now() - c.hoursAgo * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
      s.db.prepare('UPDATE calls SET at = ? WHERE id = (SELECT MAX(id) FROM calls)').run(at);
    }
  }
  return s;
}

const POOL = { accounts: ['codex', 'codex-ek'], cooldownHours: 5 };

function approved(): Policy {
  return { ...loadPolicy(), approved: true };
}

test('the policy setup makes never starts at high effort, nor at Opus while another family is there', () => {
  const p = loadPolicy();
  for (const [name, role] of Object.entries(p.roles)) {
    assert.notEqual(role.use[0].effort, 'high', name);
    if (name !== 'watch_hard') assert.doesNotMatch(role.use[0].model, /opus/i, name); // asked only when the watch gives up
  }
});

test('unapproved policy refuses every call', () => {
  const s = new Store(':memory:');
  assert.throws(() => resolveRole({ ...loadPolicy(), approved: false }, s, 'probe'), PolicyError);
});

test('unknown role refuses instead of guessing', () => {
  assert.throws(() => resolveRole(approved(), new Store(':memory:'), 'do_anything'), /run setup/);
});

test('pool spreads load to the account with fewer tokens in the last 5h', () => {
  const s = storeWith([{ agent: 'codex', tokens: 50_000 }, { agent: 'codex-ek', tokens: 10_000 }]);
  assert.equal(pickAccount(s, POOL)?.agentId, 'codex-ek');
});

test('5h tie is broken by 7-day usage', () => {
  const s = storeWith([{ agent: 'codex', tokens: 90_000, hoursAgo: 48 }, { agent: 'codex-ek', tokens: 10_000, hoursAgo: 48 }]);
  assert.equal(pickAccount(s, POOL)?.agentId, 'codex-ek');
});

test('a rate-limited account is skipped until its cooldown passes', () => {
  const s = storeWith([{ agent: 'codex-ek', tokens: 0, limited: true }, { agent: 'codex', tokens: 80_000 }]);
  assert.equal(pickAccount(s, POOL)?.agentId, 'codex');
  const old = storeWith([{ agent: 'codex-ek', tokens: 0, limited: true, hoursAgo: 6 }, { agent: 'codex', tokens: 80_000 }]);
  assert.equal(pickAccount(old, POOL)?.agentId, 'codex-ek');
});

test('both codex accounts limited → next rung (Gemini) instead of failing', () => {
  const s = storeWith([{ agent: 'codex', tokens: 0, limited: true }, { agent: 'codex-ek', tokens: 0, limited: true }]);
  const r = resolveRole(approved(), s, 'produce_low');
  assert.equal(r.agentId, 'agy');
  assert.equal(r.model, 'gemini-helium-medium');
});

test('high effort needs a recorded failed medium attempt of the same step', () => {
  const s = new Store(':memory:');
  const runId = s.createRun({ mode: 'feature', title: 't', budgetCalls: 15 });
  const taskId = s.createTask({ runId, title: 't', risk: 'high', budgetCalls: 10, verifyReserve: 3 });
  const at = { taskId, stepKey: 'produce' };
  assert.equal(resolveRole(approved(), s, 'produce_high', at).effort, 'medium');
  // Asking for rung 2 without evidence is refused (Codex review finding #9).
  assert.throws(() => resolveRole(approved(), s, 'produce_high', { ...at, attempt: 1 }), /needs 1 failed attempt/);
  assert.throws(() => resolveRole(approved(), s, 'produce_high', { attempt: 1 }), /recorded failures/);

  const id = s.reserveCall({ runId, taskId, stepKey: 'produce', kind: 'produce', agentId: 'codex', family: 'gpt' });
  s.completeCall(id, { ok: false, estimated: false, durationMs: 1, timedOut: false, rateLimited: false, error: 'tests failed' });
  assert.equal(resolveRole(approved(), s, 'produce_high', { ...at, attempt: 1 }).effort, 'high');
  assert.throws(() => resolveRole(approved(), s, 'produce_high', { ...at, attempt: 2 }), /needs 2 failed attempt/);
  assert.throws(() => resolveRole(approved(), s, 'produce_high', { ...at, attempt: approved().roles.produce_high.use.length }), /escalation needs the owner/);
});

test('reviewer of a different family is enforced', () => {
  const s = new Store(':memory:');
  const familyOf = (agent: string, model: string) => (agent.startsWith('codex') ? 'gpt' : model.startsWith('claude') ? 'claude' : 'gemini');
  const r = resolveRole(approved(), s, 'acceptance_tests', { avoidFamily: 'gpt', familyOf });
  assert.equal(r.agentId, 'agy');
});

test('every choice carries a reason for the report', () => {
  const r = resolveRole(approved(), new Store(':memory:'), 'produce_medium');
  assert.match(r.why, /role produce_medium rung 1\/\d: .*pool pick codex/);
});
