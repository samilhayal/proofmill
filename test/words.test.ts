import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paper } from '../src/papers.ts';
import { commandWords, shown } from '../src/words.ts';
import { change } from '../src/setup/propose.ts';

test('words: English commands, options and values mean the same as the first names', () => {
  assert.deepEqual(commandWords(['team', '--repo', 'x']), ['team', '--repo', 'x']);
  assert.deepEqual(commandWords(['continue', '--team', '4', '--by', 'worker']), ['continue', '--team', '4', '--by', 'isci']);
  assert.deepEqual(commandWords(['research', '--kind', 'bug', 'why']), ['research', '--kind', 'hata', 'why']);
  assert.deepEqual(commandWords(['devam', '--ekip', '4']), ['continue', '--team', '4']);
  assert.deepEqual(commandWords([]), []);
});

test('words: a request is never translated', () => {
  assert.deepEqual(commandWords(['run', 'feature', '--repo', 'team', 'chat']), ['run', 'feature', '--repo', 'team', 'chat']);
  assert.deepEqual(commandWords(['idea', '--by', 'constructor']), ['idea', '--by', 'constructor']);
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
  assert.deepEqual(commandWords(['make', '--repo', 'x', '--kind', 'image', 'a text']), ['make', '--repo', 'x', '--kind', 'gorsel', 'a text']);
});

test('words: the English command reaches its code', () => {
  const r = spawnSync(process.execPath, ['src/cli.ts', 'team'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /usage: proofmill team/);
});

test('words: what is stored under its first name is shown in English', () => {
  assert.deepEqual(['tamamlandi', 'dogrulanmadi', 'cakisti', 'kod', 'sohbet', 'gonder', 'gpt'].map(shown), ['done', 'unverified', 'conflict', 'code', 'chat', 'push', 'gpt']);
});

test('papers: a project with the first file names keeps them, a new one gets the English ones', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'papers-'));
  try {
    mkdirSync(path.join(dir, 'docs/proofmill'), { recursive: true });
    assert.equal(paper(dir, 'design'), 'docs/proofmill/design.md');
    writeFileSync(path.join(dir, 'docs/proofmill/tasarim.md'), 'x');
    assert.equal(paper(dir, 'design'), 'docs/proofmill/tasarim.md');
    writeFileSync(path.join(dir, 'docs/proofmill/design.md'), 'x');
    assert.equal(paper(dir, 'design'), 'docs/proofmill/design.md');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('words: nothing Proofmill shows is Turkish', () => {
  const files = spawnSync('git', ['ls-files', '-z', 'src', 'skill', 'templates', 'setup.mjs', 'README.md', 'DESIGN.md', 'docs', 'bench', 'config'], { encoding: 'utf8' }).stdout.split('\0').filter((f) => f && !f.endsWith('.png') && existsSync(f));
  // Names that are only read: older projects and what the owner may still type or say.
  const known = /Seçilen yön|birleştir|gönder|gerekmez|çok yakında|takılan|replaceAll|LETTERS|\/ı\/g|Şule Ğüç|^description: /;
  const left = files.flatMap((f) => readFileSync(f, 'utf8').split('\n').map((l, i) => ({ at: `${f}:${i + 1}`, l })).filter(({ l }) => /[ğışĞİŞçÇ]/.test(l) && !known.test(l)));
  assert.deepEqual(left.map((x) => x.at), []);
});
