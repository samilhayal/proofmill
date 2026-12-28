import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ledger, ledgerPath, readCodexLimits, usedNow } from '../src/store/ledger.ts';
import { loadPolicy, pickAccount, resolveRole } from '../src/router/policy.ts';
import { checkDailyCap, LEVEL_CAP } from '../src/budget/budget.ts';
import { gatedCall } from '../src/engine/call.ts';
import { fakeAdapter } from '../src/agents/fake.ts';
import { Store } from '../src/store/db.ts';

const POOL = { accounts: ['codex', 'codex-ek'], cooldownHours: 5 };
const NOW = new Date('2026-12-19T12:00:00Z');
const inSec = (h: number) => Math.floor(NOW.getTime() / 1000) + h * 3600;

test('tests never use the real ledger file', () => {
  assert.equal(ledgerPath(), ':memory:');
});

function sessionLine(at: string, p5: number, p7: number, resets5 = inSec(2), resets7 = inSec(100)) {
  return JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', info: {}, rate_limits: { primary: { used_percent: p5, window_minutes: 300, resets_at: resets5 }, secondary: { used_percent: p7, window_minutes: 10080, resets_at: resets7 } } } });
}

test('codex limits come from the newest session log line with rate limits', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'proofmill-codexhome-'));
  try {
    assert.equal(readCodexLimits('codex', home), undefined, 'no sessions → no reading');
    const day = path.join(home, 'sessions', '2026', '12', '19');
    mkdirSync(day, { recursive: true });
    writeFileSync(path.join(day, 'rollout-a.jsonl'), `${sessionLine('2026-12-19T09:00:00Z', 10, 3)}\n{"type":"other"}\n${sessionLine('2026-12-19T10:00:00Z', 40, 7)}\n`);
    const old = path.join(home, 'sessions', '2026', '12', '01');
    mkdirSync(old, { recursive: true });
    writeFileSync(path.join(old, 'rollout-z.jsonl'), `${sessionLine('2026-12-01T10:00:00Z', 99, 99)}\n`);
    const r = readCodexLimits('codex', home)!;
    assert.equal(r.primary?.usedPercent, 40);
    assert.equal(r.secondary?.usedPercent, 7);
    assert.equal(r.at, '2026-12-19T10:00:00Z');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a window that has reset counts as empty', () => {
  assert.equal(usedNow({ usedPercent: 80, windowMinutes: 300, resetsAt: inSec(-1) }, NOW), 0);
  assert.equal(usedNow({ usedPercent: 80, windowMinutes: 300, resetsAt: inSec(1) }, NOW), 80);
});

test('balancing prefers the account with more real headroom and skips a full one', () => {
  const l = new Ledger(':memory:');
  const reading = (p5: number, p7: number) => ({ agentId: 'x', at: NOW.toISOString(), primary: { usedPercent: p5, windowMinutes: 300, resetsAt: inSec(2) }, secondary: { usedPercent: p7, windowMinutes: 10080, resetsAt: inSec(100) }, source: 't' });
  // Factory tokens say codex is idle, but its real reading (incl. the owner's own use) is at 70%.
  const ekId = l.start({ agentId: 'codex-ek' });
  l.complete(ekId, { ok: true, inputTokens: 90_000, outputTokens: 1_000, rateLimited: false });
  const limits = (id: string) => (id === 'codex' ? reading(70, 10) : reading(20, 5));
  assert.equal(pickAccount(l, POOL, NOW, limits)?.agentId, 'codex-ek');
  const full = (id: string) => (id === 'codex' ? reading(10, 99) : reading(96, 5));
  assert.equal(pickAccount(l, POOL, NOW, full), undefined, 'both full → none');
  l.close();
});

test('every gated call lands in the shared ledger, cached tokens included; the Claude guard reads it', async () => {
  const ledger = new Ledger(':memory:');
  const store = new Store(':memory:');
  try {
    const runId = store.createRun({ mode: 'review', title: 't', budgetCalls: 5 });
    const a = fakeAdapter('codex', 'gpt', () => ({ answer: 'ok' }));
    const r = await gatedCall({ store, ledger, runId, kind: 'verify', run: async () => ({ agentId: 'codex', ok: true, output: 'ok', text: 'ok', usage: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 5, estimated: false }, durationMs: 1, exitCode: 0, timedOut: false, rateLimited: false, rawStdout: '', rawStderr: '' }) }, a, { prompt: 'p', cwd: '.', mode: 'read', timeoutMs: 1000, model: 'm' });
    assert.equal(r.status, 'ran');
    const row = ledger.db.prepare('SELECT agent_id, status, input_tokens, cached_input_tokens, output_tokens FROM calls').get() as Record<string, unknown>;
    assert.deepEqual({ ...row }, { agent_id: 'codex', status: 'done', input_tokens: 100, cached_input_tokens: 80, output_tokens: 5 });
    // Another project's Claude calls count against today's guard.
    for (let i = 0; i < LEVEL_CAP.normal!.dailyCalls; i++) ledger.start({ agentId: 'claude', project: 'other' });
    assert.equal(checkDailyCap(ledger, 'claude', LEVEL_CAP.normal).ok, false);
  } finally {
    store.close();
    ledger.close();
  }
});

// ── Review fixes ──

test('ledger review: test mode wins over an inherited PROOFMILL_LEDGER', () => {
  const before = process.env.PROOFMILL_LEDGER;
  process.env.PROOFMILL_LEDGER = 'C:/should/not/be/used.db';
  try {
    assert.equal(ledgerPath(), ':memory:');
  } finally {
    if (before === undefined) delete process.env.PROOFMILL_LEDGER;
    else process.env.PROOFMILL_LEDGER = before;
  }
});

test('ledger review: an event without windows does not hide an earlier full reading', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'proofmill-codexhome-'));
  try {
    const day = path.join(home, 'sessions', '2026', '12', '19');
    mkdirSync(day, { recursive: true });
    const empty = JSON.stringify({ timestamp: '2026-12-19T11:00:00Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: null, secondary: null } } });
    const onlyPrimary = JSON.stringify({ timestamp: '2026-12-19T10:30:00Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 30, window_minutes: 300, resets_at: inSec(2) }, secondary: null } } });
    writeFileSync(path.join(day, 'rollout-a.jsonl'), `${sessionLine('2026-12-19T10:00:00Z', 10, 100)}\n${onlyPrimary}\n${empty}\n`);
    const r = readCodexLimits('codex', home)!;
    assert.equal(r.primary?.usedPercent, 30, 'newest valid primary');
    assert.equal(r.secondary?.usedPercent, 100, 'weekly cap still seen');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('ledger review: an account without a reading is not preferred over one with real headroom', () => {
  const l = new Ledger(':memory:');
  const known = { agentId: 'codex-ek', at: NOW.toISOString(), primary: { usedPercent: 20, windowMinutes: 300, resetsAt: inSec(2) }, secondary: { usedPercent: 5, windowMinutes: 10080, resetsAt: inSec(100) }, source: 't' };
  assert.equal(pickAccount(l, POOL, NOW, (id) => (id === 'codex-ek' ? known : undefined))?.agentId, 'codex-ek');
  assert.equal(pickAccount(l, POOL, NOW, () => undefined)?.agentId, 'codex', 'no readings at all → token order still picks one');
  l.close();
});

test('ledger review: the Claude guard and the pending row are one transaction', () => {
  const l = new Ledger(':memory:');
  const cap = { dailyCalls: 1, dailyTokens: 1_000_000 };
  const first = l.startGuarded({ agentId: 'claude' }, (u) => checkDailyCap(u, 'claude', cap));
  assert.ok('id' in first);
  const second = l.startGuarded({ agentId: 'claude' }, (u) => checkDailyCap(u, 'claude', cap));
  assert.ok('refused' in second, 'the still-running first call holds the only slot');
  l.close();
});

test('a used-up daily cap skips the Claude reviewer and falls back to Gemini', () => {
  const policy = loadPolicy();
  const s = new Store(':memory:');
  const ok = resolveRole(policy, s, 'review_of_gpt', { broken: () => false });
  assert.equal(ok.agentId, 'claude');
  assert.equal(ok.model, 'sonnet');
  const full = resolveRole(policy, s, 'review_of_gpt', { broken: (id) => id === 'claude' });
  assert.equal(full.agentId, 'agy');
  s.close();
});

test('abandon fence: a worker cannot overwrite an abandoned task, abandon cannot overwrite a finished one', () => {
  const s = new Store(':memory:');
  const runId = s.createRun({ mode: 'quick', title: 't', budgetCalls: 4 });
  const a = s.createTask({ runId, title: 'a', risk: 'low', budgetCalls: 4, verifyReserve: 2 });
  s.setTaskStatus(a, 'running');
  assert.equal(s.abandonTask(a), true);
  assert.equal(s.finishTask(a, 'tamamlandi'), false);
  assert.equal(s.task(a).status, 'basarisiz');
  const b = s.createTask({ runId, title: 'b', risk: 'low', budgetCalls: 4, verifyReserve: 2 });
  s.setTaskStatus(b, 'running');
  assert.equal(s.finishTask(b, 'tamamlandi'), true);
  assert.equal(s.abandonTask(b), false);
  assert.equal(s.task(b).status, 'tamamlandi');
  s.close();
});

test('policy v5.2: the security reviewer is Claude first and never the producer family', () => {
  const policy = loadPolicy();
  const s = new Store(':memory:');
  const familyOf = (a: string, m: string) => (a === 'claude' ? 'claude' : a === 'agy' ? (m.startsWith('claude') ? 'claude' : 'gemini') : 'gpt');
  assert.equal(resolveRole(policy, s, 'review_security', { avoidFamily: 'gpt', familyOf }).agentId, 'claude');
  assert.equal(resolveRole(policy, s, 'review_security', { avoidFamily: 'gemini', familyOf }).agentId, 'claude');
  // Claude producer → GPT; daily cap used up with a GPT producer → Gemini.
  assert.equal(familyOf(resolveRole(policy, s, 'review_security', { avoidFamily: 'claude', familyOf }).agentId, 'x'), 'gpt');
  assert.equal(resolveRole(policy, s, 'review_security', { avoidFamily: 'gpt', familyOf, broken: (id) => id === 'claude' }).agentId, 'agy');
  s.close();
});
