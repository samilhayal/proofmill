// The small-change check, corrections as edits, and how the token cap counts.

import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { smallCheck } from '../src/engine/small.ts';
import type { Gate } from '../src/gates/gates.ts';
import { Store } from '../src/store/db.ts';
import { applyEdits } from '../src/tests/edits.ts';

test('edits: only a text that stands there once is replaced; line ends stay', () => {
  assert.deepEqual(applyEdits('a\r\nb\r\n', [{ find: 'a\nb', replace: 'a\nc' }]), { text: 'a\r\nc\r\n', missed: [] });
  assert.deepEqual(applyEdits('x x', [{ find: 'x', replace: 'y' }, { find: '', replace: 'z' }, { find: 'none', replace: '' }]), { text: 'x x', missed: ['x', '', 'none'] });
  assert.equal(applyEdits('one', [{ find: 'one', replace: '$& two' }, { find: 'two', replace: 'three' }]).text, '$& three');
});

test('the token cap counts a cached token as a tenth, whether a CLI reports it inside the input or beside it', () => {
  const store = new Store(':memory:');
  try {
    const runId = store.createRun({ mode: 'feature', title: 't', budgetCalls: 9 });
    const taskId = store.createTask({ runId, title: 't', risk: 'low', budgetCalls: 9, verifyReserve: 0 });
    const spend = (family: 'gpt' | 'claude' | 'gemini', inputTokens: number, cachedInputTokens: number | undefined, outputTokens: number) =>
      store.completeCall(store.reserveCall({ runId, taskId, kind: 'produce', agentId: family, family }), { ok: true, inputTokens, cachedInputTokens, outputTokens, estimated: false, durationMs: 1, timedOut: false, rateLimited: false });
    spend('gpt', 100_000, 90_000, 1_000);
    assert.equal(store.weightedTokens(taskId), 20_000);
    spend('claude', 5_000, 40_000, 1_000);
    assert.equal(store.weightedTokens(taskId), 30_000);
    spend('claude', 5_000, 4_000, 0);
    spend('gemini', 500, undefined, 100);
    assert.equal(store.weightedTokens(taskId), 36_000);
  } finally { store.close(); }
});

const node = (name: string, kind: Gate['kind'], code: string): Gate => ({ name, kind, cmd: process.execPath, args: ['-e', code] });
const TESTS = node('test', 'test', "const s=require('fs').readFileSync('app.txt','utf8');const ok=s.includes('iyi');console.log((ok?'✔':'✖')+' iyi (1ms)\\nℹ tests 1\\nℹ pass '+(ok?1:0)+'\\nℹ fail '+(ok?0:1)+'\\nℹ cancelled 0');process.exit(s.includes('iyi')?0:1)");
// Stands in for the robot: its "pictures" are the text of the app.
const ROBOT = node('play', 'play', "const fs=require('fs');fs.mkdirSync('.proofmill/play',{recursive:true});const s=fs.readFileSync('app.txt','utf8');fs.writeFileSync('.proofmill/play/ana.png',s);fs.writeFileSync('.proofmill/play/sabit.png','x');if(s.includes('yeni'))fs.writeFileSync('.proofmill/play/yeni.png','y')");

async function changed(text: string, fn: (repo: string) => Promise<void>) {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'proofmill-small-'));
  const git = (...a: string[]) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, windowsHide: true }).status, 0);
  try {
    writeFileSync(path.join(repo, 'app.txt'), 'iyi\n');
    git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'a');
    writeFileSync(path.join(repo, 'app.txt'), text);
    await fn(repo);
  } finally { rmSync(repo, { recursive: true, force: true, maxRetries: 3 }); }
}

test('a small change: screens are paired and a broken check is said, without a model', async () => {
  await changed('iyi yeni\n', async (repo) => {
    const r = await smallCheck(repo, { gates: [TESTS, ROBOT] });
    assert.deepEqual([r.ok, r.files, r.changed, r.added, r.gone, r.same], [true, ['app.txt'], ['ana.png'], ['yeni.png'], [], 1], JSON.stringify(r));
    assert.match(readFileSync(r.page!, 'utf8'), /Değişen \(1\)[\s\S]*once\/ana\.png[\s\S]*simdi\/ana\.png/);
    assert.equal(readFileSync(path.join(path.dirname(r.page!), 'once', 'ana.png'), 'utf8').trim(), 'iyi');
    assert.equal(readFileSync(path.join(repo, 'app.txt'), 'utf8'), 'iyi yeni\n', 'the open change is left alone');
  });
  await changed('kötü\n', async (repo) => {
    const r = await smallCheck(repo, { gates: [TESTS] });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.ok(!r.page && !r.gates[0].ok);
  });
  await changed('iyi\n', async (repo) => {
    await assert.rejects(smallCheck(repo, { gates: [TESTS] }), /no commit "HEAD~1"|nothing changed/);
    assert.ok(!existsSync(path.join(repo, '.proofmill', 'karsilastirma')));
  });
});
