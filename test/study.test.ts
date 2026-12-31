// Studying another product, the signs of a template, and the questions before a plan. No model, no network.
import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { excerpts, readFiles, shapeOf, studyStep, visit, withoutCopies, type Study } from '../src/engine/study.ts';
import { BRANCHES, openBranches, QUESTIONS_FILE } from '../src/engine/questions.ts';
import { lockTrouble, readTells, tellLines } from '../src/play/tells.ts';
import { Store } from '../src/store/db.ts';
import type { StepContext } from '../src/engine/steps.ts';
import type { WorkerCall } from '../src/engine/dispatch.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const inDir = async (fn: (dir: string) => unknown) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-study-test-'));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const SECRET_SAUCE = 'function streakKeeper(days){return days.missed<=1?days.count+1:Math.floor(days.count/2)}';
const found: Study = { answer: 'a', steps: [{ what_happens: `It runs ${SECRET_SAUCE} each day`, evidence: 'app.js', sure: false }], rules: [], data: [], why_it_works: [], take: [{ idea: 'forgive one day', ours: 'o' }], leave: [], still_unknown: [] };

async function withStudy(output: unknown, fn: (c: StepContext, calls: WorkerCall[]) => Promise<void>) {
  await inDir(async (repo) => {
    const store = new Store(':memory:');
    const calls: WorkerCall[] = [];
    try {
      await fn({ repo, store, go: true, dispatcher: {
        pick: (role) => ({ role, agentId: 'codex', model: 'm', family: 'gpt', why: '' }),
        async call(_w, call) {
          calls.push(call);
          return { ok: true, result: { agentId: 'codex', ok: true, output, text: '', usage: { estimated: true }, durationMs: 0, exitCode: 0, timedOut: false, rateLimited: false, rawStdout: '', rawStderr: '' } };
        },
      } }, calls);
    } finally { store.close(); }
  });
}

test('study: files are searched for the words, and what was copied from them does not reach the result', async () => {
  await withStudy(found, async (c, calls) => {
    const app = path.join(c.repo, 'other');
    mkdirSync(app);
    writeFileSync(path.join(app, 'app.js'), `${'x;'.repeat(3_000)}${SECRET_SAUCE}`);
    writeFileSync(path.join(app, '.env'), 'STREAK_KEY=do-not-read');
    writeFileSync(path.join(app, 'setup.exe'), 'streak');
    const r = await studyStep(c, app, 'How does the streak forgive a day?', ['streak', 'penguin']);
    assert.equal(r.ok, true, r.lines.join());
    assert.equal(calls.length, 1);
    assert.match(calls[0].prompt, /streakKeeper/);
    assert.match(calls[0].prompt, /Not found anywhere in the code: penguin/);
    assert.doesNotMatch(calls[0].prompt, /do-not-read/, 'files with keys are never read');
    assert.ok(calls[0].prompt.length < 12_000, 'only the places around the words are sent');
    const text = readFileSync(r.files[0], 'utf8');
    assert.doesNotMatch(text, /Math\.floor/);
    assert.match(text, /copied text removed/);
    assert.match(text, /a conclusion, not seen/);
    assert.match(r.lines.join(), /1 packed file/);
    assert.match(r.lines.join(), /1 piece\(s\) copied/);

    const none = await studyStep(c, app, 'q', ['penguin']);
    assert.equal(none.ok, false);
    assert.equal(calls.length, 1, 'nothing found: no model is paid');
    const dry = await studyStep({ ...c, go: false }, app, 'q', ['streak']);
    assert.equal(dry.planned.length, 1);
    assert.equal(calls.length, 1);
    await assert.rejects(studyStep(c, 'http://127.0.0.1/', 'q', []), /not a public https address/);
    assert.throws(() => readFiles(path.join(app, '.env')), /keys or sign-ins/);
  });
});

test('study: the places where the words meet come first; an answer shows its shape and not its values', () => {
  const code = [{ name: 'a.js', text: `${('share' + ' '.repeat(800)).repeat(20)}share the streak card` }];
  assert.match(excerpts(code, ['share', 'streak']), /share the streak card/);
  assert.ok(excerpts(code, ['share', 'streak'], 500).length < 700);
  assert.equal(shapeOf({ user: { mail: 'someone@example.com', days: [1, 2] } }), '{user: {mail, days: [number]}}');
  assert.deepEqual(withoutCopies(['own  words'], ['something else']), { value: ['own  words'], cut: 0 });
});

test('study: a site is only read: nothing that writes leaves, and sign-in pages are left alone', async (t) => {
  const got: string[] = [];
  const server = http.createServer((q, a) => {
    got.push(`${q.method} ${q.url}`);
    if (q.url === '/app.js') return a.end("fetch('/api/day?user=42').then(r=>r.json());fetch('/api/save',{method:'POST',body:'x'});");
    if (q.url!.startsWith('/api')) return a.setHeader('content-type', 'application/json').end('{"streak":7,"name":"Ada"}');
    a.setHeader('content-type', 'text/html').end('<title>t</title><p>Keep your streak</p><a href="/login">Sign in</a><a href="/de/">Deutsch</a><a href="/streak">How streaks work</a><script src="/app.js"></script>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await inDir(async (dir) => {
      let m;
      try { m = await visit(ROOT, `${origin}/`, ['streak'], dir, { open: async (u) => u.origin === origin }); } catch (e) {
        if (/no browser|playwright is not installed/i.test((e as Error).message)) return t.skip((e as Error).message.split('\n')[0]);
        throw e;
      }
      assert.deepEqual(m.screens.map((s) => new URL(s.url).pathname), ['/', '/streak']);
      assert.ok(m.screens.every((s) => existsSync(s.file)));
      assert.ok(!got.some((g) => g.startsWith('POST') || /login|\/de\//.test(g)), got.join());
      const seen = m.requests.join('\n');
      assert.match(seen, /GET .*\/api\/day\?user \(fetch, 200, answer \{streak, name\}\)/);
      assert.match(seen, /POST .*\/api\/save \(fetch, not sent\)/);
      assert.doesNotMatch(seen, /42|Ada/);
      assert.ok(m.code.some((c) => c.name.endsWith('/app.js')));
      await assert.rejects(visit(ROOT, `${origin}/`, [], dir), /not a public https address/);
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('questions: a branch counts only when it says how it was settled; a new project starts with none', async () => {
  await inDir((dir) => {
    assert.equal(openBranches(dir), undefined);
    mkdirSync(path.join(dir, 'docs/proofmill'), { recursive: true });
    cpSync(path.join(ROOT, 'templates/web', QUESTIONS_FILE), path.join(dir, QUESTIONS_FILE));
    assert.deepEqual(openBranches(dir), Object.keys(BRANCHES));
    const lines = Object.keys(BRANCHES).map((b) => `- ${b} (user): settled like this`);
    writeFileSync(path.join(dir, QUESTIONS_FILE), [...lines.slice(3), '- who: no word on how', '- problem (guessed): x is so', '- feeling (decided): '].join('\n'));
    assert.deepEqual(openBranches(dir), ['who', 'problem', 'feeling']);
    writeFileSync(path.join(dir, QUESTIONS_FILE), lines.join('\r\n'));
    assert.deepEqual(openBranches(dir), []);
  });
});

test('design signs: one line per kind, wanted ones left out; only the pinned packages are accepted', () => {
  const answer = JSON.stringify([
    { antipattern: 'gradient-text', name: 'Gradient text', snippet: 'a\n b', selector: 'h1' },
    { antipattern: 'gradient-text', name: 'Gradient text', selector: 'h2' },
    { antipattern: 'overused-font', name: 'Overused font', snippet: 'Inter' },
  ]);
  const tells = readTells(answer);
  assert.deepEqual(tellLines([{ screen: 'main/end', tells }, { screen: 'b/end', tells }], { 'overused-font': 'the brand font' }), ['gradient-text: Gradient text (a b); at h1, h2; on main/end, b/end']);
  assert.throws(() => readTells('{"error":"x"}'), /unknown answer/);
  assert.throws(() => readTells('[{"x":1}]'), /unknown answer/);

  const want = { impeccable: 'sha512-a', '@impeccable/cli-linux-x64': 'sha512-b' };
  const lock = (o: Record<string, string>) => ({ packages: { '': {}, ...Object.fromEntries(Object.entries(o).map(([k, integrity]) => [`node_modules/${k}`, { integrity }])) } });
  assert.equal(lockTrouble(lock(want), want), undefined);
  assert.match(lockTrouble(lock({ impeccable: 'sha512-z' }), want)!, /not the version that was checked/);
  assert.match(lockTrouble(lock({ impeccable: 'sha512-a', other: 'sha512-q' }), want)!, /unexpected package/);
  assert.match(lockTrouble({}, want)!, /missing/);
});
