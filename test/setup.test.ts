// Setup: what is suggested for which machine, and that nothing is used or saved unasked.
// The CLIs are never started here: every machine is a fixed list.

import { AGY, ALL, CLAUDE, CODEX, EK, MACHINE } from './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { sandboxWaits } from '../src/agents/preflight.ts';
import { policyDispatcher, secondEye } from '../src/engine/dispatch.ts';
import { fakeAdapter } from '../src/agents/fake.ts';
import { balance, resolveRole, type Policy } from '../src/router/policy.ts';
import { agyModels, codexModels } from '../src/setup/detect.ts';
import { change, jobTable, propose } from '../src/setup/propose.ts';
import { installSkill, runSetup, skillDir } from '../src/setup/setup.ts';
import { readSettings, SettingsError } from '../src/setup/settings.ts';
import { Store } from '../src/store/db.ts';
import { Ledger } from '../src/store/ledger.ts';

const rungs = (p: Policy, role: string) => p.roles[role]?.use.map((r) => `${r.agent} ${r.model}${r.effort ? ` ${r.effort}` : ''}`);
const SOL = 'pool:gpt gpt-6.2-sol medium';
const SOL_LOW = 'pool:gpt gpt-6.2-sol low';
const HELIUM = 'agy gemini-helium-medium';
const SONNET = 'claude sonnet medium';

test('lists: codex hides internal models and keeps its order; agy keeps only Gemini', () => {
  const json = JSON.stringify({ models: [{ slug: 'b', visibility: 'list', priority: 2 }, { slug: 'x', visibility: 'hide', priority: 0 }, { slug: 'a', visibility: 'list', priority: 1 }] });
  assert.deepEqual(codexModels(json), ['a', 'b']);
  assert.deepEqual(codexModels('not json'), []);
  assert.deepEqual(agyModels('gemini-helium-medium\tGemini Helium\r\nclaude-opus-5-5-high\tClaude\nLog in first'), ['gemini-helium-medium']);
});

test('three families: the everyday model first, the strong one only for hard work, Opus never first, high never first', () => {
  const p = propose(MACHINE, { use: ALL }).policy;
  assert.deepEqual(p.pools, { gpt: { accounts: ['codex', 'codex-ek'], cooldownHours: 5 } });
  assert.deepEqual(rungs(p, 'produce_low')!.slice(0, 3), [SOL_LOW, SOL, HELIUM]);
  assert.deepEqual(rungs(p, 'produce_medium')!.slice(0, 3), [SOL_LOW, SOL, 'pool:gpt gpt-6.3-astra medium']);
  assert.deepEqual(rungs(p, 'produce_high')!.slice(0, 2), ['pool:gpt gpt-6.3-astra medium', 'pool:gpt gpt-6.3-astra high']);
  assert.deepEqual(rungs(p, 'acceptance_tests')!.slice(0, 2), [SOL, HELIUM]);
  assert.deepEqual(rungs(p, 'review_of_gpt'), [SONNET, HELIUM]);
  assert.deepEqual(rungs(p, 'review_of_claude')!.slice(0, 2), [SOL, 'pool:gpt gpt-6.2-sol high']);
  assert.deepEqual(rungs(p, 'review_security'), [SONNET, SOL, HELIUM]);
  assert.deepEqual([rungs(p, 'idea_gpt'), rungs(p, 'idea_gemini'), rungs(p, 'idea_claude')], [[SOL], [HELIUM], undefined]);
  assert.deepEqual([rungs(p, 'research')![0], rungs(p, 'research_second')![0]], [SOL, HELIUM], 'two families look into the same question');
  assert.equal(rungs(p, 'research_quick')![0], 'pool:gpt gpt-6.1-terra low', 'plain facts need no more');
  assert.equal(rungs(p, 'image')![0], 'pool:gpt gpt-6.1-terra low');
  assert.equal(rungs(p, 'watch')![0], SONNET);
  for (const [name, role] of Object.entries(p.roles)) {
    assert.notEqual(role.use[0].effort, 'high', name);
    if (name !== 'watch_hard') assert.doesNotMatch(role.use[0].model, /opus/i, name);
  }
});

test('second eye: a third family first, then another model of the judge, never the author or the same model twice', () => {
  const eye = (machine: typeof MACHINE, author: string, a = {}) => {
    const s = propose(machine, a);
    const store = new Store(':memory:');
    const ledger = new Ledger(':memory:');
    try {
      const d = policyDispatcher(store, s.policy, s.accounts.map((x) => fakeAdapter(x.id, x.cli === 'codex' ? 'gpt' : x.cli === 'agy' ? 'gemini' : 'claude', () => ({ answer: '' }))), ledger);
      const first = d.pick(`review_of_${author}`, { avoidFamily: author });
      const w = secondEye(d, author, first);
      const guard = secondEye(d, author, first, 'review_security');
      return [first, w, guard].map((x) => x && `${x.family} ${x.model}`);
    } finally {
      store.close();
      ledger.close();
    }
  };
  assert.deepEqual(eye(MACHINE, 'claude'), ['gpt gpt-6.2-sol', 'gemini gemini-helium-medium', 'gemini gemini-helium-medium']);
  assert.deepEqual(eye(MACHINE, 'gpt').slice(0, 2), ['claude sonnet', 'gemini gemini-helium-medium']);
  assert.deepEqual(eye([CLAUDE, CODEX], 'claude'), ['gpt gpt-6.2-sol', 'gpt gpt-6.3-astra', 'gpt gpt-6.2-sol']);
  assert.deepEqual(eye([CLAUDE], 'claude'), ['claude opus', 'claude sonnet', 'claude sonnet']);
  assert.deepEqual(eye([{ ...CLAUDE, models: ['sonnet'] }], 'claude')[1], undefined, 'one model cannot argue with itself');
  const row = (machine: typeof MACHINE, id: string) => jobTable(propose(machine)).find((r) => r.id === id)!;
  assert.match(row(MACHINE, 'ikinci').who, /Gemini/);
  assert.match(row(MACHINE, 'guvenlik').who, /Gemini/);
  assert.match(row([{ ...CLAUDE, models: ['sonnet'] }], 'ikinci').warn!, /one model looks/);
});

test('a second codex account is never used unasked; a signed-out or unknown one is refused', () => {
  const s = propose(MACHINE);
  assert.deepEqual(s.accounts.map((a) => a.id), ['claude', 'codex', 'agy']);
  assert.deepEqual(rungs(s.policy, 'produce_low')![0], 'codex gpt-6.2-sol low');
  assert.throws(() => propose([{ ...CODEX, signedIn: false }, CLAUDE], { use: ['codex'] }), /not signed in/);
  assert.throws(() => propose(MACHINE, { use: ['baska'] }), /not on this computer/);
  assert.throws(() => propose([{ ...CLAUDE, signedIn: false }]), SettingsError);
});

test('two accounts of a family only get models both of them list', () => {
  const s = propose([CLAUDE, CODEX, { ...EK, models: ['gpt-6.1-sol', 'gpt-6.1-terra'] }], { use: ['claude', 'codex', 'codex-ek'] });
  assert.equal(rungs(s.policy, 'produce_low')![0], 'pool:gpt gpt-6.1-sol low');
});

test('koru goes last everywhere; caps follow the level', () => {
  const s = propose(MACHINE, { use: ALL, usage: { gpt: 'koru', claude: 'bol', gemini: 'normal' } });
  assert.equal(rungs(s.policy, 'produce_low')![0], HELIUM);
  assert.equal(rungs(s.policy, 'acceptance_tests')!.at(-1), SOL);
  assert.equal(rungs(s.policy, 'review_of_gemini')![0], SONNET);
  assert.deepEqual(s.caps, { codex: { dailyCalls: 10, dailyTokens: 400_000 }, 'codex-ek': { dailyCalls: 10, dailyTokens: 400_000 }, agy: { dailyCalls: 40, dailyTokens: 1_500_000 } });
  assert.throws(() => propose(MACHINE, { usage: { gpt: 0 } }), /1 to 100/);
  assert.throws(() => propose(MACHINE, { usage: { gpt: 'çok' as never } }), /save, normal, plenty/);
});

test('a job given by hand goes to that family, but nobody checks their own work', () => {
  const s = propose(MACHINE, { use: ALL, set: { test: 'gemini', denetim: 'claude' } });
  const row = (id: string) => jobTable(s).find((r) => r.id === id)!;
  assert.match(row('test').who, /^Gemini/);
  assert.match(row('denetim').who, /^GPT/, 'Claude writes the code here');
  assert.match(row('denetim').warn!, /nobody reviews their own work/);
  assert.equal(rungs(propose(MACHINE, { set: { test: 'gpt:gpt-6.1-terra' } }).policy, 'acceptance_tests')![0], 'codex gpt-6.1-terra medium');
  for (const [set, why] of [[{ gorsel: 'claude' }, /cannot do/], [{ tset: 'gpt' }, /there is no job/], [{ test: 'gpt:olmayan' }, /is not in this account/], [{ test: 'gpt*2' }, /only for code and idea/], [{ kod: 'claude*9' }, /1-5 agents at once/], [{ test: 'gpt+gemini' }, /choose one model/]] as const) {
    assert.throws(() => propose(MACHINE, { set }), why);
  }
});

test('one membership: its models share the jobs, judging on the strong one, and three voices argue', () => {
  const alone = propose([CLAUDE]);
  const row = (id: string, s = alone) => jobTable(s).find((r) => r.id === id)!;
  assert.equal(alone.policy.oneFamily, true);
  assert.deepEqual(rungs(alone.policy, 'produce_medium')!.slice(0, 2), ['claude sonnet low', SONNET]);
  assert.equal(rungs(alone.policy, 'review_of_claude')![0], 'claude opus medium');
  assert.equal(rungs(alone.policy, 'review_security')![0], SONNET, 'two models miss different things');
  assert.deepEqual(Object.keys(alone.policy.roles).filter((r) => r.startsWith('idea_')), ['idea_claude-1', 'idea_claude-2', 'idea_claude-3']);
  assert.match(row('fikir').who, /3 × Claude · opus/);
  assert.ok(jobTable(alone).every((r) => r.who !== 'nobody'), 'every job has somebody');

  const opus = propose([CLAUDE], change([CLAUDE], {}, 'kod=claude:opus*3'));
  assert.deepEqual([opus.writer, opus.parallel, rungs(opus.policy, 'produce_low')![0]], ['isci', 3, 'claude opus low']);
  assert.match(row('kod', opus).backup!, /3 workers at once: Claude · opus · low; if its limit is full Claude · sonnet/);

  for (const only of [[CODEX], [AGY]]) assert.ok(propose(only).policy.oneFamily);
});

test('nobody checks their own work when another family is there; a missing reviewer stays missing', () => {
  const store = new Store(':memory:');
  const familyOf = (id: string) => (id === 'claude' ? 'claude' : 'gpt');
  assert.equal(resolveRole(propose([CLAUDE]).policy, store, 'review_of_claude', { avoidFamily: 'claude', familyOf }).sameFamily, true);
  const two = propose([CLAUDE, CODEX]).policy;
  assert.throws(() => resolveRole(two, store, 'review_of_claude', { avoidFamily: 'claude', familyOf, broken: (id) => id === 'codex' }), /nobody checks their own work/);
  store.close();
});

test('equal jobs go to the family furthest behind its share; tests and reviews keep their order', () => {
  const s = propose(MACHINE, { use: ALL, usage: { claude: 'normal', gpt: 'bol', gemini: 'normal' } });
  const familyOf = (id: string) => (id === 'claude' ? 'claude' : id === 'agy' ? 'gemini' : 'gpt');
  const used = (tokens: Record<string, number>) => balance(s.policy, { agentUsageSince: (id: string) => ({ calls: 0, tokens: tokens[id] ?? 0 }), rateLimitedSince: () => false }, s.usage, familyOf);
  assert.deepEqual(rungs(used({}), 'produce_low'), rungs(s.policy, 'produce_low'), 'nothing used: the suggested order');
  // GPT may use twice what Gemini may; two accounts count together.
  assert.match(rungs(used({ codex: 60_000, 'codex-ek': 60_000, agy: 70_000 }), 'produce_low')![0], /^claude/);
  assert.match(rungs(used({ codex: 60_000, 'codex-ek': 60_000, agy: 70_000, claude: 90_000 }), 'produce_low')![0], /^pool:gpt/);
  assert.match(rungs(used({ codex: 90_000, 'codex-ek': 90_000, agy: 70_000, claude: 91_000 }), 'produce_low')![0], /^agy/);
  assert.deepEqual(rungs(used({ codex: 9e6 }), 'acceptance_tests'), rungs(s.policy, 'acceptance_tests'));
  assert.deepEqual(rungs(used({ claude: 9e6 }), 'review_of_gpt'), [SONNET, HELIUM]);
});

test('an account at its daily cap is passed over by the dispatcher', () => {
  const store = new Store(':memory:');
  const ledger = new Ledger(':memory:');
  const policy: Policy = { approved: true, pools: {}, roles: { plan_check: { use: [{ agent: 'a', model: 'm' }, { agent: 'b', model: 'm' }], why: '' } } };
  const d = policyDispatcher(store, policy, [fakeAdapter('a', 'gpt', () => ({})), fakeAdapter('b', 'gemini', () => ({}))], ledger, { caps: { a: { dailyCalls: 1, dailyTokens: 1_000 } } });
  assert.equal(d.pick('plan_check').agentId, 'a');
  ledger.start({ agentId: 'a', project: 'x' });
  assert.equal(d.pick('plan_check').agentId, 'b');
  store.close();
  ledger.close();
});

test('a model that hit its limit is passed over: another model of the same account goes on', async () => {
  const store = new Store(':memory:');
  const ledger = new Ledger(':memory:');
  const policy: Policy = { approved: true, oneFamily: true, pools: {}, roles: { plan_check: { use: [{ agent: 'a', model: 'opus' }, { agent: 'a', model: 'sonnet' }], why: '' } } };
  const full = fakeAdapter('a', 'claude', (c) => (c.model === 'opus' ? { exitCode: 1, stderr: 'usage limit reached' } : {}));
  const d = policyDispatcher(store, policy, [full], ledger);
  const w = d.pick('plan_check');
  assert.equal(w.model, 'opus');
  await d.call(w, { prompt: 'x', cwd: os.tmpdir(), disposableCwd: true, mode: 'read', timeoutMs: 20_000 }, { runId: store.createRun({ mode: 'plan', title: 't', budgetCalls: 5 }), stepKey: 'plan', kind: 'verify' });
  assert.equal(d.pick('plan_check').model, 'sonnet');
  store.close();
  ledger.close();
});

test('words: they sit on the earlier choices, and a blocked project never drops out', () => {
  const a = change(MACHINE, { block: ['Yasakli'], usage: { claude: 'koru' }, set: { test: 'gpt', plan: 'gpt' } }, 'kota=gpt:bol,gemini:%20 plan=oneri kod=sohbet hesap=+codex-ek,-agy yasak=Yeni Proje, Diğer');
  assert.deepEqual(a, { use: ['claude', 'codex', 'codex-ek'], usage: { claude: 'koru', gpt: 'bol', gemini: 20 }, set: { test: 'gpt', kod: 'sohbet' }, block: ['Yasakli', 'Yeni Proje', 'Diğer'] });
  assert.throws(() => change(MACHINE, {}, 'testi gemini yapsın'), /is not clear/);
});

interface Case {
  answers?: (string | undefined)[];
  words?: string;
  save?: boolean;
  before?: string;
  find?: typeof MACHINE;
}

/** Runs setup with typed answers, its own settings file and no network. */
async function typed({ answers = [], words, save, before, find = MACHINE }: Case, fn: (r: { code: number; said: string; file: string; notes: number }) => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-kur-'));
  const env = { PROOFMILL_SETTINGS: path.join(dir, 'settings.json'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), PROOFMILL_AGENTS_DIR: path.join(dir, 'agents') };
  const own = Object.keys(env).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  if (before !== undefined) writeFileSync(env.PROOFMILL_SETTINGS, before);
  const said: string[] = [];
  let notes = 0;
  try {
    const code = await runSetup({
      words, save, find: async () => find, sync: async () => { notes++; return { synced: [], skipped: ['a'], failed: [] }; },
      talk: { say: (l) => said.push(l), ask: async (q) => { said.push(q); return answers.shift(); } },
    });
    fn({ code, said: said.join('\n'), file: env.PROOFMILL_SETTINGS, notes });
    assert.deepEqual(answers, [], 'every answer was asked for');
  } finally {
    for (const [k, v] of own) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('one Enter: the suggestion is saved, the extra account stays out, the chat command is there', async () => {
  await typed({ answers: [''] }, ({ code, file, said, notes }) => {
    assert.equal(code, 0);
    const s = readSettings(file);
    assert.deepEqual(s.accounts.map((a) => a.id), ['claude', 'codex', 'agy']);
    assert.deepEqual([s.writer, s.chat, s.parallel, s.policy.approved, notes], ['sohbet', 'claude', 1, true, 1]);
    const skill = readFileSync(path.join(path.dirname(file), 'claude', 'skills', 'proofmill', 'SKILL.md'), 'utf8');
    assert.doesNotMatch(skill, /\{\{home\}\}|--go\b/);
    assert.match(said, /do not ask for permission again/, 'the screen says what the yes covers');
  });
});

test('typed changes redraw the screen; a wrong one changes nothing', async () => {
  await typed({ answers: ['hesap=+codex-ek kod=gpt*2', 'test=opus', 'test=gemini kota=claude:koru,gpt:50', 'yasak=Gizli, Diğer', ''] }, ({ code, said, file }) => {
    assert.equal(code, 0);
    const s = readSettings(file);
    assert.deepEqual(s.accounts.map((a) => a.id), ALL);
    assert.deepEqual([s.writer, s.parallel], ['isci', 2]);
    assert.deepEqual(s.usage, { claude: 'koru', gpt: 50, gemini: 'normal' });
    assert.deepEqual(s.blockedProjects, ['Gizli', 'Diğer']);
    assert.deepEqual(s.answers.set, { kod: 'gpt*2', test: 'gemini' });
    assert.match(said, /"opus" is not among the accounts/);
  });
});

test('leaving, or an input that ends, saves nothing', async () => {
  for (const answers of [['q'], ['test=gemini', undefined]]) {
    await typed({ answers }, ({ code, said, file, notes }) => {
      assert.equal(code, 1);
      assert.match(said, /nothing was saved/);
      assert.ok(!existsSync(path.dirname(file) + '/claude') && !existsSync(file) && !notes);
    });
  }
});

test('--save asks nothing; a later setup keeps the old file and the blocked names', async () => {
  const before = JSON.stringify(propose(MACHINE, { use: ALL, block: ['Yasakli'], usage: { claude: 'koru' } }));
  await typed({ save: true, words: 'kota=gemini:bol yasak=Yeni', before }, ({ file }) => {
    const s = readSettings(file);
    assert.deepEqual([s.blockedProjects, s.usage.claude, s.usage.gemini, s.accounts.length], [['Yasakli', 'Yeni'], 'koru', 'bol', 4]);
    assert.equal(readdirSync(path.dirname(file)).filter((f) => f.startsWith('settings.')).length, 2, 'the earlier file is kept');
  });
});

test('a broken settings file is never replaced: its blocked names would be lost', async () => {
  await assert.rejects(typed({ save: true, before: '{' }, () => {}), /list of projects never to be touched/);
});

test('an account that signed out since the last setup is dropped, and said', async () => {
  const before = JSON.stringify(propose(MACHINE, { use: ALL, set: { test: 'gemini' } }));
  await typed({ save: true, before, find: [CLAUDE, CODEX, EK, { ...AGY, signedIn: false, models: [] }] }, ({ said, file }) => {
    assert.deepEqual(readSettings(file).accounts.map((a) => a.id), ['claude', 'codex', 'codex-ek']);
    assert.match(said, /agy from the earlier setup can no longer/);
    assert.match(said, /test=gemini from the earlier setup no longer/);
  });
});

test('no account at all: it says what to do and saves nothing; only Codex: the command goes to its folder', async () => {
  await typed({ save: true, find: [{ ...CLAUDE, signedIn: false, models: [] }] }, ({ code, said, file }) => {
    assert.equal(code, 1);
    assert.match(said, /claude auth login/);
    assert.ok(!existsSync(file));
  });
  await typed({ save: true, find: [CODEX] }, ({ said, file }) => {
    assert.equal(readSettings(file).chat, 'gpt');
    assert.ok(existsSync(path.join(path.dirname(file), 'agents', 'skills', 'proofmill', 'SKILL.md')));
    assert.match(said, /Codex/);
  });
  assert.equal(skillDir('gemini'), undefined);
});

test('the chat command: an own, different file is kept beside the new one', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-skill-'));
  try {
    const first = installSkill(dir);
    assert.equal(first.kept, undefined);
    assert.equal(installSkill(dir).kept, undefined, 'the same text needs no copy');
    writeFileSync(first.file, 'benim');
    assert.equal(readFileSync(installSkill(dir).kept!, 'utf8'), 'benim');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('codex sandbox on Windows: a second folder that took it over is seen without starting anything', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-sandbox-'));
  const users = (home: string, at: number) => {
    const f = path.join(dir, home, '.sandbox-secrets', 'sandbox_users.json');
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, '');
    utimesSync(f, at, at);
  };
  try {
    mkdirSync(path.join(dir, '.codex'));
    const codex = path.join(dir, '.codex');
    assert.deepEqual(sandboxWaits(codex, 'win32'), {}, 'never set up');
    assert.equal(sandboxWaits(codex, 'linux'), undefined);
    users('.codex', 1_000);
    assert.equal(sandboxWaits(codex, 'win32'), undefined);
    users('.codex-ek', 2_000);
    assert.deepEqual(sandboxWaits(codex, 'win32'), { holder: 'codex-ek' });
    assert.equal(sandboxWaits(path.join(dir, '.codex-ek'), 'win32'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a project the owner took off the blocked list by hand does not come back with the next setup', async () => {
  const was = propose(MACHINE, { use: ALL, block: ['Eski', 'Yasakli'] });
  await typed({ save: true, words: 'sinir=sonnet:medium', before: JSON.stringify({ ...was, blockedProjects: ['Yasakli'] }) }, ({ file }) => {
    assert.deepEqual([readSettings(file).blockedProjects, readSettings(file).answers.block], [['Yasakli'], ['Yasakli']]);
  });
});

test('one command: the program leaves the npm cache for a lasting place; an update keeps what it saved, another folder is never emptied', async () => {
  const { fromCache, settle } = await import(new URL('../src/setup/settle.mjs', import.meta.url).href);
  assert.equal(fromCache('C:\\npm\\_npx\\1\\node_modules\\proofmill'), true);
  assert.equal(fromCache('/home/x/proofmill'), false);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-settle-'));
  const put = (f: string, text: string) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), text); };
  try {
    put('from/package.json', '{"name":"proofmill"}');
    put('from/src/cli.ts', 'new');
    assert.deepEqual(settle(path.join(dir, 'from'), path.join(dir, 'app')), { updated: false });
    put('app/.proofmill/note', 'mine');
    put('app/src/old.ts', 'gone in the new version');
    put('from/src/cli.ts', 'newer');
    assert.deepEqual(settle(path.join(dir, 'from'), path.join(dir, 'app')), { updated: true });
    assert.equal(readFileSync(path.join(dir, 'app/src/cli.ts'), 'utf8'), 'newer');
    assert.equal(readFileSync(path.join(dir, 'app/.proofmill/note'), 'utf8'), 'mine');
    assert.ok(!existsSync(path.join(dir, 'app/src/old.ts')));
    put('other/photo.jpg', 'x');
    assert.throws(() => settle(path.join(dir, 'from'), path.join(dir, 'other')), /holds something else/);
    assert.ok(existsSync(path.join(dir, 'other/photo.jpg')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
