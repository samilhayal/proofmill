// The owner's choice of models: what may work, who comes next, and one project's own table.
// No CLI is started and no model is called.

import { AGY, CLAUDE, CODEX, MACHINE } from './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { codexAdapter } from '../src/agents/codex.ts';
import { ownDispatcher } from '../src/engine/dispatch.ts';
import { levelOf, looser, refusal } from '../src/router/limits.ts';
import type { Policy } from '../src/router/policy.ts';
import { change, jobTable, propose } from '../src/setup/propose.ts';
import { projectModels, settingsLines } from '../src/setup/setup.ts';
import { projectFile, readSettings, settingsFor, writerFor, writeSettings } from '../src/setup/settings.ts';
import { Store } from '../src/store/db.ts';

const all = (p: Policy) => Object.entries(p.roles).flatMap(([role, r]) => r.use.map((u) => ({ role, ...u })));
const rungs = (p: Policy, role: string) => p.roles[role]?.use.map((r) => `${r.agent} ${r.model}${r.effort ? ` ${r.effort}` : ''}`);
const said = (line: string, find = MACHINE) => propose(find, change(find, {}, line));

test('levels: known models are placed; one nobody placed counts as strong', () => {
  assert.deepEqual(['haiku', 'gpt-6.1-terra', 'gpt-6-luna', 'sonnet', 'gpt-6.2-sol', 'gemini-helium-medium', 'opus', 'gpt-6.3-astra', 'gemini-4-neon-medium', 'gpt-9-nova'].map(levelOf), [0, 0, 0, 1, 1, 1, 2, 2, 2, 2]);
  assert.deepEqual(['gemini-4-neon-low', 'gpt-9-nova-low', 'gemini-helium-low'].map(levelOf), [2, 2, 0], 'low effort does not make a strong model light');
  assert.match(refusal({ ceiling: 'sonnet:medium' }, { model: 'sonnet' })!, /or unknown/, 'without an effort nobody knows what would run');
  assert.deepEqual([looser('opus', 'sonnet'), looser('sonnet', 'sonnet:medium'), looser(undefined, 'sonnet'), looser('sonnet:low', 'sonnet:medium'), looser('opus', undefined)], [true, true, true, false, false]);
  assert.equal(refusal({ ceiling: 'gpt-6.2-sol:medium' }, { model: 'sonnet', effort: 'medium' }), undefined);
  assert.match(refusal({ ceiling: 'gpt-6.2-sol:medium' }, { model: 'sonnet', effort: 'high' })!, /effort above the ceiling .* or unknown/);
  assert.match(refusal({ ceiling: 'gpt-6.2-sol:medium' }, { model: 'gemini-helium-high' })!, /effort above the ceiling .* or unknown/);
  assert.match(refusal({ ceiling: 'gpt-6.2-sol' }, { model: 'opus', effort: 'low' })!, /above the ceiling/);
  assert.match(refusal({ ban: ['Astra'] }, { model: 'gpt-7-astra' })!, /banned/, 'a later one with the same name too');
});

test('a banned model and anything above the ceiling is in no job, also not as a backup', () => {
  const banned = said('yasakmodel=astra').policy;
  assert.ok(all(banned).every((u) => !/astra/.test(u.model)));
  assert.equal(rungs(banned, 'produce_high')![0], 'codex gpt-6.2-sol medium');
  const low = said('sinir=gpt-6.2-sol:medium').policy;
  assert.ok(all(low).every((u) => levelOf(u.model) <= 1 && u.effort !== 'high'), JSON.stringify(all(low)));
  assert.equal(said('sinir=sol:medium').answers.ceiling?.endsWith('-sol:medium'), true, 'a short name is enough');
  assert.throws(() => said('yasakmodel=astra kritik=gpt:gpt-6.3-astra'), /cannot be used, "astra" is banned/);
  assert.throws(() => said('sinir=sonnet test=claude:opus'), /above the ceiling/);
  assert.throws(() => said('sinir=sonnet yedek=claude:opus'), /above the ceiling/);
  assert.throws(() => said('sinir=gpt-6'), /fits several models/);
  assert.throws(() => said('sinir=sonnet:maximum'), /effort must be low, medium/);
  assert.throws(() => said('yasakmodel=opsu'), /no model has/);
  assert.throws(() => propose([CLAUDE, { ...CODEX, models: ['gpt-6.3-astra'] }], { ban: ['astra'] }), /GPT: all its models are banned/);
  // A ban outlives the model: a machine that no longer lists it can still be set up.
  assert.deepEqual(propose([CLAUDE], { ban: ['astra'] }).answers.ban, ['astra']);
  assert.deepEqual(rungs(said('sinir=haiku yedek=claude:haiku', [CLAUDE, CODEX]).policy, 'produce_medium'), ['codex gpt-6.1-terra low', 'claude haiku medium', 'codex gpt-6.1-terra medium'], 'a backup keeps its account when its family has no everyday model left');
  const a = change(MACHINE, { ban: ['astra', 'opus'], ceiling: 'sonnet' }, 'ban=-opus ceiling=none');
  assert.deepEqual([a.ban, a.ceiling], [['astra'], undefined]);
});

test('critical work, backups, texts and pictures go to the model that was chosen', () => {
  const s = said('kritik=claude:opus yedek=gemini,claude metin=claude');
  assert.equal(rungs(s.policy, 'produce_high')![0], 'claude opus medium');
  assert.equal(rungs(s.policy, 'produce_medium')![0], 'codex gpt-6.2-sol low');
  assert.match(rungs(s.policy, 'produce_medium')![1], /^agy/, 'the first backup comes right after the first choice');
  assert.match(rungs(s.policy, 'acceptance_tests')!.slice(1, 3).join(), /^agy.*,claude/);
  assert.deepEqual([writerFor(s, 'high'), writerFor(s, 'medium')], ['isci', 'sohbet'], 'a model named for critical work writes it itself');
  assert.equal(writerFor(said('kod=gpt kritik=sohbet'), 'high'), 'sohbet');
  assert.equal(rungs(said('kod=gpt kritik=claude:opus').policy, 'produce_high')![0], 'claude opus medium', 'the narrower choice wins');
  assert.equal(rungs(said('kritik=claude:opus guvenlik=gemini').policy, 'review_security')![0], 'agy gemini-helium-medium');
  const row = (line: string, id: string, find = MACHINE) => jobTable(said(line, find)).find((r) => r.id === id)!.who;
  assert.match(row('', 'gorsel'), /^GPT · gpt-6\.1-terra/);
  assert.match(row('', 'metin'), /this chat/);
  assert.match(row('metin=claude', 'metin'), /sonnet/);
  assert.equal(row('gorsel=yok', 'gorsel'), 'off');
  assert.equal(said('gorsel=yok').policy.roles.image, undefined);
  assert.equal(row('', 'gorsel', [CLAUDE, AGY]), 'no account can draw');
  assert.throws(() => said('gorsel=claude'), /cannot do/);
  assert.match(settingsLines(said('sinir=sonnet:medium yasakmodel=opus')).join('\n'), /Ceiling.*sonnet:medium\nModels never used: opus/);
});

async function project(fn: (repo: string, say: string[], run: (words?: string, save?: boolean) => Promise<void>) => Promise<void>) {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'proofmill-model-'));
  const before = readFileSync(process.env.PROOFMILL_SETTINGS!, 'utf8');
  const lines: string[] = [];
  try {
    await fn(repo, lines, (words, save) => projectModels(repo, { words, save, find: async () => MACHINE, say: (l) => lines.push(l) }));
  } finally {
    writeFileSync(process.env.PROOFMILL_SETTINGS!, before);
    rmSync(repo, { recursive: true, force: true });
  }
}

test('one project gets its own table; setup and other projects keep theirs', async () => {
  await project(async (repo, lines, run) => {
    await run();
    assert.match(lines.join('\n'), /Nothing was chosen/);
    await run('kritik=claude:opus');
    assert.ok(!existsSync(projectFile(repo)), 'nothing is saved unasked');
    await run('kritik=claude:opus yasakmodel=astra', true);
    const store = new Store(':memory:');
    try {
      assert.equal(ownDispatcher(store, repo).pick('produce_high').model, 'opus');
      assert.notEqual(ownDispatcher(store).pick('produce_high').model, 'opus');
    } finally { store.close(); }
    assert.ok(all(settingsFor(repo).policy).every((u) => !/astra/.test(u.model)));
    assert.deepEqual(settingsFor(repo).blockedProjects, readSettings().blockedProjects);
    await run('test=gemini', true);
    assert.equal(settingsFor(repo).answers.set?.kritik, 'claude:opus', 'a later change sits on the earlier ones');
    await assert.rejects(run('kota=claude:bol'), /only in the setup/);
  });
});

test('what setup rules out later holds for a project chosen earlier; so does a table edited by hand', async () => {
  await project(async (repo, _lines, run) => {
    await run('kritik=claude:opus', true);
    const s = readSettings();
    writeSettings({ ...s, answers: { ...s.answers, ban: ['opus'], ceiling: 'gpt-6.2-sol:medium' } }); // the table itself still names stronger ones
    for (const at of [repo, undefined]) assert.ok(all(settingsFor(at).policy).every((u) => levelOf(u.model) <= 1 && u.effort !== 'high'), String(at));
    await assert.rejects(run('yasakmodel=-opus'), /only the setup lifts/);
    writeSettings({ ...s, answers: { ...s.answers, ceiling: 'sonnet:medium' } });
    for (const w of ['sinir=opus', 'sinir=yok', 'sinir=sonnet']) await assert.rejects(run(w), /can only lower/, w);
    await assert.rejects(run('kritik=claude:sonnet sinir=haiku:low'), /above the ceiling/, 'a choice above the new ceiling is said, not dropped');
    await run('kritik=claude:haiku sinir=haiku:low', true);
    assert.ok(all(settingsFor(repo).policy).every((u) => levelOf(u.model) === 0));
    assert.equal(settingsFor(repo).answers.ceiling, 'haiku:low');
    writeSettings({ ...s, accounts: s.accounts.filter((a) => a.id !== 'agy') });
    assert.ok(all(settingsFor(repo).policy).every((u) => u.agent !== 'agy'), 'an account taken out of setup is gone here too');
    writeFileSync(projectFile(repo), '{');
    assert.throws(() => settingsFor(repo), /cannot be read/);
  });
});

test('codex: the picture tool opens only for a drawing call, and its pictures come back in order', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'proofmill-codex-'));
  const id = '01234567-89ab-cdef-0123-456789abcdef';
  try {
    const a = codexAdapter('codex', home);
    const call = { prompt: 'x', cwd: home, mode: 'read' as const, model: 'm', timeoutMs: 1 };
    const args = (draw: boolean) => { try { return a.build({ ...call, draw }, home).args.join(' '); } catch (e) { return /codex/.test(String(e)) ? undefined : assert.fail(String(e)); } };
    if (args(false)) { // the CLI is installed here
      assert.match(args(false)!, /--disable image_generation/);
      assert.doesNotMatch(args(true)!, /--disable image_generation/);
      assert.match(args(true)!, /--enable image_generation/);
    }
    const dir = path.join(home, 'generated_images', id);
    mkdirSync(dir, { recursive: true });
    for (const f of ['b.png', 'not.txt']) writeFileSync(path.join(dir, f), f);
    const run = { stdout: `{"type":"thread.started","thread_id":"${id}"}\n`, stderr: '', exitCode: 0, timedOut: false, durationMs: 1, outputFileText: 'done' };
    assert.deepEqual(a.parse(run, { ...call, draw: true }).pictures, [path.join(dir, 'b.png')]);
    assert.equal(a.parse(run, call).pictures, undefined);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
