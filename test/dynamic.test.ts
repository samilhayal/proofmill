// How hard a model thinks and who goes first follow the job, what is left of each account, and what
// happened before. No model is called.
import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeAdapter, claudeLimits } from '../src/agents/claude.ts';
import { fakeAdapter } from '../src/agents/fake.ts';
import { finish } from '../src/agents/run.ts';
import type { AccountLimits, AgentCall } from '../src/agents/types.ts';
import { policyDispatcher } from '../src/engine/dispatch.ts';
import { agyLimits, parseAgyUsage } from '../src/router/agy-usage.ts';
import type { Policy } from '../src/router/policy.ts';
import { Store } from '../src/store/db.ts';
import { Ledger } from '../src/store/ledger.ts';

const soon = Math.round(Date.now() / 1000) + 3600;
const used = (p5: number, p7 = 10): AccountLimits => ({ primary: { usedPercent: p5, windowMinutes: 300, resetsAt: soon }, secondary: { usedPercent: p7, windowMinutes: 10_080, resetsAt: soon + 90_000 } });
const sol = (effort: string) => ({ agent: 'codex', model: 'gpt-6.2-sol', effort });
const helium = { agent: 'agy', model: 'gemini-helium-medium' };
const policy = (extra: Partial<Policy['roles']> = {}): Policy => ({ approved: true, pools: {}, roles: {
  produce_low: { use: [sol('low'), sol('medium'), helium], why: '', share: true },
  produce_medium: { use: [sol('low'), sol('medium'), helium], why: '' },
  ...extra,
} });

function withRun(fn: (o: { ledger: Ledger; run: (p?: Policy, left?: Record<string, AccountLimits>) => ReturnType<typeof policyDispatcher> }) => void): void {
  const store = new Store(':memory:');
  const ledger = new Ledger(':memory:');
  const agent = (id: string, family: 'gpt' | 'gemini' | 'claude', left?: AccountLimits) => ({ ...fakeAdapter(id, family, () => ({ answer: '' })), ...(left ? { remaining: () => left } : {}) });
  try {
    fn({ ledger, run: (p = policy(), left = {}) => policyDispatcher(store, p, [agent('codex', 'gpt', left.codex), agent('agy', 'gemini', left.agy), agent('claude', 'claude', left.claude)], ledger) });
  } finally {
    store.close();
    ledger.close();
  }
}

test('work that did not pass goes one step up, never past what the table allows', () => {
  withRun(({ run }) => {
    const d = run();
    const first = d.pick('produce_medium');
    assert.equal(first.effort, 'low');
    const up = d.stronger!(first)!;
    assert.deepEqual([up.agentId, up.model, up.effort], ['codex', 'gpt-6.2-sol', 'medium']);
    assert.equal(d.stronger!(up), undefined, 'another family is no step up: it may be the one that checks');
  });
});

test('a light first choice that keeps failing a job starts higher there, and only there', () => {
  withRun(({ ledger, run }) => {
    const w = run().pick('produce_medium');
    for (const ok of [false, true, false]) run().tried!(w, ok);
    assert.equal(run().pick('produce_medium').effort, 'low', 'three goes prove nothing');
    run().tried!(w, false);
    assert.equal(run().pick('produce_medium').effort, 'medium');
    assert.equal(run().pick('produce_low').effort, 'low');
    for (let i = 0; i < 6; i++) ledger.noteTry('produce_medium', w.model, w.effort, true);
    assert.equal(run().pick('produce_medium').effort, 'low', 'it is given another chance once it does well');
  });
});

test('every membership: a full account is passed over, a nearly full one goes last where others are as good', () => {
  withRun(({ run }) => {
    assert.equal(run(policy(), { codex: used(85) }).pick('produce_low').agentId, 'agy');
    assert.equal(run(policy(), { codex: used(85) }).pick('produce_medium').agentId, 'codex', 'quality first where the order matters');
    const full = run(policy(), { codex: used(97) });
    assert.equal(full.pick('produce_medium').agentId, 'agy');
    assert.equal(Math.round(full.opensAt!()! / 1000), soon, 'the night knows when to come back');
    assert.throws(() => run(policy(), { codex: used(97), agy: used(20, 99) }).pick('produce_medium'), /no usable model/);
  });
  withRun(({ run }) => assert.equal(run().opensAt!(), undefined));
  withRun(({ ledger, run }) => {
    const p = policy({ watch: { use: [{ agent: 'claude', model: 'sonnet', effort: 'medium' }, helium], why: '' } });
    assert.equal(run(p).pick('watch').agentId, 'claude');
    ledger.noteLimits('claude', used(96));
    assert.equal(run(p).pick('watch').agentId, 'agy', 'Claude reports its limits with every call');
    ledger.noteLimits('claude', { primary: { usedPercent: 96, windowMinutes: 300, resetsAt: soon - 7200 } });
    assert.equal(run(p).pick('watch').agentId, 'claude', 'the window has started anew');
  });
});

test('limits are read from what the CLIs print', () => {
  const event = (status: string) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status, unifiedWindows: { five_hour: { utilization: 0.35, resetsAt: soon }, seven_day: { utilization: 0.54, resetsAt: soon } } } });
  assert.deepEqual([claudeLimits(event('allowed'))?.primary?.usedPercent, claudeLimits(event('allowed'))?.secondary?.usedPercent], [35, 54]);
  assert.equal(claudeLimits('{"type":"result"}'), undefined);
  const rows = parseAgyUsage(`Gemini Models\tWeekly Limit Remaining\t36%\t2027-01-03T01:05:09Z\nGemini Models\tFive Hour Limit Remaining\t100%\t\nClaude and GPT models\tFive Hour Limit Remaining\t1%\t`);
  assert.deepEqual([agyLimits(rows)?.primary?.usedPercent, agyLimits(rows)?.secondary?.usedPercent], [0, 64], 'the other pool is not ours');

  const call: AgentCall = { prompt: 'x', cwd: '.', mode: 'read', timeoutMs: 1 };
  const system = '{"type":"system","subtype":"init"}';
  const end = (stdout: string, exitCode = 0) => finish(claudeAdapter(), call, { stdout, stderr: '', exitCode, timedOut: false, durationMs: 1 });
  const good = end([system, event('allowed'), '{"type":"result","subtype":"success","is_error":false,"result":"tamam","usage":{"input_tokens":3,"output_tokens":2}}'].join('\n'));
  assert.deepEqual([good.ok, good.text, good.limits?.primary?.usedPercent, good.usage.inputTokens], [true, 'tamam', 35, 3]);
  const file = '{"type":"user","message":{"content":"docs: rate limit exceeded, usage limit reached, 429"}}';
  assert.equal(end([system, event('allowed'), file].join('\n'), 1).rateLimited, false, 'a file about limits is not a limit');
  assert.equal(end([system, file].join('\n')).ok, false, 'cut off before its result');
  assert.equal(end([system, event('allowed'), '{"type":"result","is_error":true,"result":"You have hit your usage limit"}'].join('\n'), 1).rateLimited, true);
  assert.equal(end('{"type":"result","result":"eski","usage":{"input_tokens":1,"output_tokens":1}}').text, 'eski', 'an older CLI prints one document');
});
