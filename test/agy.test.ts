import './fake-clis.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { agyAdapter } from '../src/agents/agy.ts';

test('agy: the prompt goes on stdin as one stream-json message, never as an argument', () => {
  const a = agyAdapter();
  const prompt = 'x'.repeat(100_000);
  const inv = a.build({ prompt, cwd: os.tmpdir(), mode: 'read', timeoutMs: 60_000 }, os.tmpdir());
  assert.ok(!inv.args.some((x) => x.length > 1000), 'no long argument (Windows command-line limit)');
  assert.ok(!inv.args.includes('-p') && !inv.args.includes('--print'));
  assert.deepEqual(JSON.parse(inv.stdin!), { event: 'user', message: { content: prompt } });
  const settings = JSON.parse(inv.args[inv.args.indexOf('--settings') + 1]);
  assert.deepEqual(settings.permissions.deny, ['mcp(*)'], 'MCP servers are denied to worker calls');
});

test('agy: the last stream-json result event is the answer; ERROR status is an error', () => {
  const a = agyAdapter();
  const run = (stdout: string) => a.parse({ stdout, stderr: '', exitCode: 0, timedOut: false, durationMs: 1 } as never, {} as never);
  const ok = run([
    '{"event":"init","init":{"model":"m"}}',
    '{"event":"step_update","step_update":{"text_delta":"PO"}}',
    '{"event":"result","result":{"status":"SUCCESS","response":"PONG\\n","usage":{"input_tokens":10,"output_tokens":2}}}',
  ].join('\n'));
  assert.equal(ok.text, 'PONG\n');
  assert.equal(ok.isError, false);
  assert.equal(ok.usage.inputTokens, 10);
  const bad = run('{"event":"result","result":{"status":"ERROR","response":"","error":"boom"}}');
  assert.equal(bad.isError, true);
  assert.equal(run('{"event":"init","init":{"model":"m"}}').isError, true, 'a stream cut off before its result is an error');
});
