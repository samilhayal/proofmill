import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { firstNames } from '../src/words.ts';
import { change } from '../src/setup/propose.ts';

test('words: English commands, options and values mean the same as the first names', () => {
  assert.deepEqual(firstNames(['team', '--repo', 'x']), ['ekip', '--repo', 'x']);
  assert.deepEqual(firstNames(['continue', '--team', '4', '--by', 'worker']), ['devam', '--ekip', '4', '--by', 'isci']);
  assert.deepEqual(firstNames(['research', '--kind', 'bug', 'why']), ['research', '--kind', 'hata', 'why']);
  assert.deepEqual(firstNames(['devam', '--ekip', '4']), ['devam', '--ekip', '4']);
  assert.deepEqual(firstNames([]), []);
});

test('words: a request is never translated', () => {
  assert.deepEqual(firstNames(['run', 'feature', '--repo', 'team', 'chat']), ['run', 'feature', '--repo', 'team', 'chat']);
  assert.deepEqual(firstNames(['idea', '--by', 'constructor']), ['idea', '--by', 'constructor']);
});

test('words: setup choices in English give the same answers', () => {
  const en = change([], { set: { plan: 'gpt' } }, 'code=chat screen=gemini plan=suggested usage=claude:save,gpt:plenty,gemini:%20 accounts=+codex-2 blocked=chat, My App');
  const tr = change([], { set: { plan: 'gpt' } }, 'kod=sohbet ekran=gemini plan=oneri kota=claude:koru,gpt:bol,gemini:%20 hesap=+codex-2 yasak=chat, My App');
  assert.deepEqual(en, tr);
  assert.deepEqual(en.block, ['chat', 'My App'], 'a project may be called like a choice');
});

test('words: the model choices have English names too', () => {
  const found = [{ id: 'claude', cli: 'claude', family: 'claude', installed: true, signedIn: true, models: ['opus', 'sonnet'] }] as Parameters<typeof change>[0];
  assert.deepEqual(change(found, {}, 'image=none text=chat critical=claude backup=claude:opus ceiling=sonnet:medium ban=opus'), change(found, {}, 'gorsel=yok metin=sohbet kritik=claude yedek=claude:opus sinir=sonnet:medium yasakmodel=opus'));
  assert.deepEqual(firstNames(['make', '--repo', 'x', '--kind', 'image', 'a text']), ['uret', '--repo', 'x', '--kind', 'gorsel', 'a text']);
});

test('words: the English command reaches its code', () => {
  const r = spawnSync(process.execPath, ['src/cli.ts', 'team'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /usage: proofmill team/);
});
