import './fake-clis.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { buildAgentEnv, isDenied } from '../src/security/env.ts';
import { validate } from '../src/agents/validate.ts';
import { extractJson, findUsage, looksRateLimited } from '../src/agents/parse-util.ts';
import { parseAgyUsage } from '../src/router/agy-usage.ts';
import { claudeAdapter } from '../src/agents/claude.ts';
import { codexAdapter } from '../src/agents/codex.ts';
import { agyAdapter } from '../src/agents/agy.ts';

test('env: allowlist keeps PATH, drops unknown and secret names', () => {
  const env = buildAgentEnv({
    source: { PATH: '/bin', RANDOM_THING: 'x', OPENAI_API_KEY: 'k', GITHUB_TOKEN: 't', DATABASE_URL: 'postgres://' },
  });
  assert.equal(env.PATH, '/bin');
  assert.equal(env.RANDOM_THING, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.DATABASE_URL, undefined);
});

test('env: passthrough cannot smuggle a denied name', () => {
  const env = buildAgentEnv({ source: { STRIPE_SECRET_KEY: 's' }, passthrough: ['STRIPE_SECRET_KEY'] });
  assert.equal(env.STRIPE_SECRET_KEY, undefined);
  assert.throws(() => buildAgentEnv({ fixed: { MY_TOKEN: 'x' } }));
  assert.equal(isDenied('CODEX_HOME'), false);
});

test('validate: required, types, enum, nested items', () => {
  const schema = {
    type: 'object',
    required: ['level', 'items'],
    properties: { level: { enum: ['high', 'low'] }, items: { type: 'array', items: { type: 'integer' } } },
  };
  assert.deepEqual(validate({ level: 'high', items: [1, 2] }, schema), []);
  assert.equal(validate({ level: 'mid', items: [1.5] }, schema).length, 2);
  assert.equal(validate({}, schema).length, 2);
});

test('extractJson and findUsage handle common CLI shapes', () => {
  assert.deepEqual(extractJson('noise {"a":1} tail'), { a: 1 });
  assert.deepEqual(findUsage({ usage: { input_tokens: 3, output_tokens: 4 } }), { inputTokens: 3, outputTokens: 4, cachedInputTokens: undefined, estimated: false });
  const gemini = { models: { 'gemini-x': { tokens: { prompt: 7, candidates: 2, cached: 1 } } } };
  assert.equal(findUsage(gemini)?.inputTokens, 7);
  assert.equal(looksRateLimited('You have hit your usage limit'), true);
  assert.equal(looksRateLimited('all good'), false);
});

test('agy usage parser reads real output format', () => {
  const sample = [
    'Gemini Models\tWeekly Limit Remaining\t77%\t2026-12-20T01:05:09Z',
    'Gemini Models\tFive Hour Limit Remaining\t100%\t2026-12-19T02:09:26Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
  ].join('\n');
  const w = parseAgyUsage(sample);
  assert.equal(w.length, 3);
  assert.deepEqual([w[0].pool, w[0].remainingPct], ['Gemini Models', 77]);
  assert.equal(w[2].resetsAt, undefined);
});

// Adapter argument checks. These guard the security flags; if a CLI is not installed the
// launcher throws and the test is skipped.
function tryBuild(fn: () => unknown): unknown {
  try {
    return fn();
  } catch (err) {
    if (/CLI not found/.test((err as Error).message)) return undefined;
    throw err;
  }
}

test('claude read mode: plan permission, read tools only, no MCP, no push', (t) => {
  const inv = tryBuild(() => claudeAdapter().build({ prompt: 'x', cwd: '.', mode: 'read', timeoutMs: 1 }, '.')) as { args: string[] } | undefined;
  if (!inv) return t.skip('claude not installed');
  const a = inv.args.join(' ');
  assert.match(a, /--permission-mode plan/);
  assert.match(a, /--tools Read,Grep,Glob/);
  assert.match(a, /--strict-mcp-config/);
  assert.match(a, /Bash\(git push:\*\)/);
  assert.doesNotMatch(a, /--tools [^ ]*Edit/);
});

test('claude write mode only allows listed command prefixes', (t) => {
  const inv = tryBuild(() => claudeAdapter().build({ prompt: 'x', cwd: '.', mode: 'write', timeoutMs: 1, allowCommands: ['npm test'] }, '.')) as { args: string[] } | undefined;
  if (!inv) return t.skip('claude not installed');
  const i = inv.args.indexOf('--allowedTools');
  assert.equal(inv.args[i + 1], 'Read,Grep,Glob,Edit,Write,Bash(npm test:*)');
});

test('codex sandbox follows access mode and uses its own CODEX_HOME', (t) => {
  const ad = codexAdapter('codex-ek', 'C:/h/.codex-ek');
  const inv = tryBuild(() => ad.build({ prompt: 'x', cwd: '.', mode: 'read', timeoutMs: 1, model: 'gpt-6.2-sol' }, '.')) as { args: string[] } | undefined;
  if (!inv) return t.skip('codex not installed');
  assert.equal(inv.args[inv.args.indexOf('-s') + 1], 'read-only');
  assert.ok(!inv.args.includes('--ephemeral'), 'sessions are logged so the ledger can read real rate limits');
  assert.equal(ad.fixedEnv.CODEX_HOME, 'C:/h/.codex-ek');
});

test('agy serves only Gemini unless the Claude fallback is enabled', () => {
  const a = agyAdapter();
  assert.deepEqual(a.families, ['gemini']);
  assert.equal(a.familyOf('gemini-helium-high'), 'gemini');
  assert.throws(() => a.build({ prompt: 'x', cwd: '.', mode: 'read', timeoutMs: 1, model: 'claude-opus-5-5-high' }, '.'), /disabled/);
  assert.deepEqual(agyAdapter({ allowClaude: true }).families, ['gemini', 'claude']);
});

test('a mistyped --dry never starts work', () => {
  const cli = path.join(import.meta.dirname, '..', 'src', 'cli.ts');
  for (const a of [['run', 'quick', '--repo', '.', 'x', '--dyr'], ['review', 'x', '--dyr'], ['run', 'quick', 'x', '--repo']]) {
    const r = spawnSync(process.execPath, [cli, ...a], { encoding: 'utf8', env: { ...process.env, PROOFMILL_SETTINGS: path.join(os.tmpdir(), 'no-such-settings.json') } });
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stdout, /^refused: (unknown option --dyr|--repo needs a value)/);
  }
});
