// What a piece of work needs and is judged by: agreed before, kept from the workers, changed by the owner. No model.
import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Dispatcher, Worker, WorkerCall } from '../src/engine/dispatch.ts';
import { approve, checkNeeds, criteriaFor, homeOf, jobNeeded, needsRev, needsSection, needsStep, readDraft, readNeeds, saveDraft } from '../src/engine/needs.ts';
import { waivers } from '../src/engine/ready.ts';
import { scoreStep } from '../src/engine/score.ts';
import { openPanel } from '../src/panel/panel.ts';
import { refusedAfter } from '../src/router/limits.ts';
import { projectFile, readSettings, settingsFor, writeSettings } from '../src/setup/settings.ts';
import type { Found } from '../src/setup/detect.ts';
import { productOf } from '../src/play/product.ts';
import { Store } from '../src/store/db.ts';

const LIST = {
  kind: 'Fatura aracı', users: 'muhasebe', criteria: [{ id: 'adim', name: 'Az adım', good: 'Fatura en çok 3 adımda kesilir.', screens: false }],
  jobs: [{ id: 'gorsel', needed: false, what: '' }, { id: 'metin', needed: true, what: 'yardım yazısı' }], skip: [{ id: 'magaza', why: 'mağazaya çıkmayacak' }, { id: 'robot', why: 'istemiyorum bunu' }],
};
const git = (dir: string, ...a: string[]) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...a], { cwd: dir, windowsHide: true }).status, 0);
async function lab(fn: (dir: string, store: Store) => Promise<void>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-ihtiyac-'));
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'index.html'), '<h1>a</h1>');
  writeFileSync(path.join(dir, '.gitignore'), '.proofmill/\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a');
  const store = new Store(':memory:');
  try { await fn(dir, store); } finally { store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
function scripted(answer: (w: Worker, c: WorkerCall, step: string) => unknown, asked: string[] = []): Dispatcher {
  return {
    pick: (role, o = {}) => { const family = role.endsWith('gemini') || o.avoidFamily === 'gpt' || (Array.isArray(o.avoidFamily) && o.avoidFamily.includes('gpt')) ? 'gemini' : 'gpt'; return { role, agentId: family, family, model: family } as Worker; },
    call: async (w: Worker, c: WorkerCall, site: { stepKey: string }) => { asked.push(c.prompt); return { ok: true, result: { agentId: w.agentId, ok: true, output: answer(w, c, site.stepKey), text: '', usage: { estimated: true }, durationMs: 0, exitCode: 0, timedOut: false, rateLimited: false, rawStdout: '', rawStderr: '' } } as never; },
  } as Dispatcher;
}

test('needs: code and security cannot be taken off, and a wish that cannot be checked is refused', () => {
  const n = checkNeeds({ ...LIST, criteria: [...LIST.criteria, { id: 'kod', name: 'Kod', good: 'ne olursa olsun geçer' }] });
  assert.deepEqual(n.criteria.map((c) => c.id), ['adim', 'kod', 'guvenlik']);
  assert.match(n.criteria[1].good, /Passes its tests/);
  assert.deepEqual(n.skip.map((s) => s.id), ['store'], 'the robot is not waived here either');
  assert.throws(() => checkNeeds({ ...LIST, criteria: [{ id: 'x', name: 'Güzel', good: 'güzel' }] }), /when it counts/);
  assert.throws(() => checkNeeds({ ...LIST, criteria: [] }), /at least one/);
  assert.throws(() => checkNeeds({ ...LIST, criteria: Array.from({ length: 7 }, (_, i) => ({ name: `Kriter ${i}`, good: 'yeterince uzun bir söz' })) }), /at most 6/);
  assert.equal(checkNeeds({ criteria: [{ name: 'Şık <b>görünüş</b>', good: 'yeterince uzun bir söz' }] }).criteria[0].id, 'sik-b-gorunus-b');
});

test('needs: only the approved list counts, a worker copy sees it, and a copy has none of its own', () => lab(async (dir) => {
  saveDraft(dir, LIST);
  assert.equal(readNeeds(dir), undefined);
  assert.equal(criteriaFor(dir).length, 7);
  assert.equal(jobNeeded(dir, 'gorsel'), true);
  approve(dir, readDraft(dir));
  assert.equal(readDraft(dir), undefined);
  assert.equal(jobNeeded(dir, 'gorsel'), false);
  const copy = path.join(dir, '.proofmill', 'kopya');
  git(dir, 'worktree', 'add', '-q', '--detach', copy);
  mkdirSync(path.join(copy, '.proofmill'), { recursive: true });
  writeFileSync(path.join(copy, '.proofmill', 'ihtiyac.json'), JSON.stringify({ criteria: [{ name: 'Kolay', good: 'her zaman geçer bu' }] }));
  assert.equal(realpathSync.native(homeOf(copy)), realpathSync.native(dir)); // Windows may name one folder two ways
  assert.match(needsSection(copy), /en çok 3 adımda/);
  assert.equal(waivers(copy).get('store'), 'mağazaya çıkmayacak');
  writeFileSync(path.join(dir, '.proofmill', 'ihtiyac.json'), '{');
  assert.throws(() => criteriaFor(dir), /cannot be read/, 'a broken list is not the same as none');
}));

test('needs: two list apart, one joins, the other objects; nothing counts before the owner', () => lab(async (dir, store) => {
  const asked: string[] = [];
  const d = scripted((w, _c, step) => (step === 'needs-object' ? { objections: [{ criterion: 'Az adım', change: '2 adım', why: 'her gün' }] } : { ...LIST, kind: w.family }), asked);
  const r = await needsStep({ repo: dir, store, dispatcher: d, go: true }, 'fatura aracı');
  assert.equal(asked.length, 4);
  assert.equal(asked[0], asked[1]);
  assert.match(asked[2], /<list_a>[\s\S]*<list_b>/);
  assert.deepEqual(readDraft(dir)?.open, ['Az adım: 2 adım (her gün)']);
  assert.ok(r.ok && !readNeeds(dir));
}));

test('scores: the agreed list is scored and nothing else; new words for a criterion ask for a new score', () => lab(async (dir, store) => {
  approve(dir, LIST);
  const asked: string[] = [];
  const d = scripted((_w, c) => ({ screens_seen: [], scores: (c.schema!.properties!.scores.items!.properties!.area as { enum: string[] }).enum.map((area) => ({ area, applies: area !== 'adim', score: 9, evidence: 'x', lifts: [] })) }), asked);
  const o = { images: [], plan: '', producerFamily: 'claude' };
  const first = await scoreStep({ repo: dir, store, dispatcher: d, go: true }, o);
  assert.deepEqual(first.card!.lines.map((l) => [l.area, l.score]), [['adim', 9], ['kod', 9], ['guvenlik', 9]], 'an agreed one cannot be called out of place at the end');
  assert.ok(first.lines.some((l) => l.includes('Az adım: 9/10')));
  assert.match(asked[0], /A pass means: Fatura en çok 3 adımda/);
  assert.doesNotMatch(asked[0], /retention/);
  asked.length = 0;
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'puan');
  first.card!.product = productOf(dir);
  approve(dir, { ...LIST, criteria: [{ ...LIST.criteria[0], good: 'Fatura en çok 2 adımda kesilir.' }] });
  const again = await scoreStep({ repo: dir, store, dispatcher: d, go: true }, { ...o, earlier: first.card });
  assert.match(asked[0], /adim: Az adım. A pass means: Fatura en çok 2/);
  assert.doesNotMatch(asked[0], /^ {2}kod:/m, 'what did not change is not paid for again');
  assert.equal(again.card!.lines.length, 3);
}));

test('panel: the owner changes the list and a model; other sites, and stale pages cannot', () => lab(async (dir) => {
  const base = readSettings();
  const found = base.accounts.map((a): Found => ({ ...a, family: a.cli === 'codex' ? 'gpt' : a.cli === 'agy' ? 'gemini' : 'claude', installed: true, signedIn: true, models: { codex: ['gpt-6.2-sol', 'gpt-6-luna'], agy: ['gemini-helium-medium'], claude: ['opus', 'sonnet', 'haiku'] }[a.cli] }));
  found.filter((f) => f.cli === 'codex').forEach((f) => f.models.push('gpt-6.3-astra'));
  writeSettings({ ...base, answers: { ...base.answers, ban: ['astra'] } });
  const p = await openPanel(dir, { port: 0, find: async () => found });
  const origin = p.url.slice(0, -1);
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${origin}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) });
  try {
    const rev = needsRev(dir);
    assert.equal((await post('/ihtiyac', { rev, needs: LIST }, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await post('/ihtiyac', { rev, needs: LIST }, { 'content-type': 'text/plain' })).status, 403);
    assert.equal((await post('/durum', {})).status, 403);
    assert.equal((await post('/ihtiyac', { rev, needs: LIST })).status, 200);
    assert.equal(readNeeds(dir)?.criteria.length, 3);
    assert.match(((await (await post('/ihtiyac', { rev, needs: LIST })).json()) as { error: string }).error, /changed meanwhile/);
    const store = Store.forProject(dir);
    store.reserveCall({ runId: store.createRun({ mode: 'feature', title: 't', budgetCalls: 9 }), stepKey: 'puan-1', kind: 'verify', agentId: 'claude', family: 'claude', model: 'sonnet' });
    store.close();
    assert.equal((await post('/ihtiyac', { rev: needsRev(dir), needs: LIST })).status, 200, 'also while work runs');

    const rows = (await (await fetch(`${origin}/modeller`)).json()) as { id: string; options: { value: string }[] }[];
    const kod = rows.find((r) => r.id === 'kod')!.options.map((x) => x.value);
    assert.ok(kod.includes('sohbet') && !rows.some((r) => r.id === 'fikir'));
    assert.equal((await post('/model', { job: 'gorsel', value: 'yok' })).status, 200);
    assert.equal(settingsFor(dir).answers.set?.gorsel, 'yok');
    assert.equal((await post('/model', { job: 'gorsel', value: 'yok sinir=yok' })).status, 409, 'nothing else rides along');
    // A banned model is shown with the reason; it works for the one job the owner said yes to, and nowhere else.
    const astra = { job: 'test', value: 'gpt:gpt-6.3-astra' };
    assert.match(JSON.stringify(rows.find((r) => r.id === 'test')!.options), /astra[^}]*banned/);
    assert.equal((await post('/model', astra)).status, 409);
    assert.equal((await post('/model', { ...astra, sure: true })).status, 200);
    const roles = settingsFor(dir).policy.roles;
    assert.match(roles.acceptance_tests.use[0].model, /astra/);
    assert.deepEqual(Object.entries(roles).filter(([, r]) => r.use.some((u) => /astra/.test(u.model))).map(([k]) => k), ['acceptance_tests']);
    assert.equal(refusedAfter({ ban: ['astra'] }, { ...roles.acceptance_tests.use[0] }, { model: 'gpt-6.3-astra' }), undefined);
    assert.ok(refusedAfter({ ban: ['astra'] }, { ...roles.acceptance_tests.use[0] }, { model: 'gpt-6.2-astra' }), 'a yes to one is no yes to another');
    assert.equal((await post('/model', { job: 'gorsel', value: 'oneri' })).status, 200);
    assert.match(settingsFor(dir).policy.roles.acceptance_tests.use[0].model, /astra/, 'another change leaves it');
    assert.equal((await post('/model', { job: 'test', value: 'oneri' })).status, 200);
    assert.doesNotMatch(JSON.stringify(settingsFor(dir).policy.roles), /astra/);
    assert.equal(readSettings().savedAt, base.savedAt, 'the setup itself is not touched');
    assert.ok(projectFile(dir).startsWith(dir));
  } finally { p.close(); writeSettings(base); }
}));
