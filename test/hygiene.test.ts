// Security patterns, copied code, unused exports, the package audit, and the chat as producer. No model.
import { PolicyError } from '../src/router/policy.ts';
import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { auditPackages, hygiene, readAudit } from '../src/gates/hygiene.ts';
import { deskDispatcher, handBack } from '../src/engine/desk.ts';
import type { Dispatcher } from '../src/engine/dispatch.ts';
import { runTask } from '../src/engine/task.ts';
import { Store } from '../src/store/db.ts';

function project(files: Record<string, string>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-hyg-'));
  const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir, encoding: 'utf8' }).stdout;
  const put = (fs: Record<string, string>) => {
    for (const [f, c] of Object.entries(fs)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), c);
    }
    g('add', '-A');
  };
  g('init', '-q');
  put(files);
  g('commit', '-qm', 'init');
  return { dir, g, put };
}
function after(before: Record<string, string>, change: Record<string, string>) {
  const p = project(before);
  try {
    p.put(change);
    return hygiene(p.dir, p.g('diff', '--cached', 'HEAD'));
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
}
const one = (line: string, file = 'src/a.ts') => after({ 'x.md': 'x' }, { [file]: `${line}\n` });

test('known holes fail, their safe forms pass', () => {
  for (const bad of [
    'const x = eval(input);', 'new Function(code)();', 'el.innerHTML = name;', 'el.innerHTML = `<b>${name}</b>`;', "el.innerHTML += '<li>' + name;", 'return <p dangerouslySetInnerHTML={{ __html: text }} />;',
    'db.query(`SELECT * FROM users WHERE id = ${id}`);', "db.query('DELETE FROM users WHERE id = ' + id);", 'exec(`git log ${branch}`);',
    'const agent = new Agent({ rejectUnauthorized: false });', 'const token = Math.random().toString(36);',
  ]) assert.equal(one(bad).fail.length, 1, bad);
  assert.equal(one('alter table notes disable row level security;', 'supabase/a.sql').fail.length, 1);
  for (const good of [
    "el.innerHTML = '';", 'el.textContent = name;', 'el.innerHTML = DOMPurify.sanitize(name);', 'if (el.innerHTML === old) return;', "db.query('SELECT * FROM users WHERE id = $1', [id]);",
    'const rows = await sql`SELECT * FROM users WHERE id = ${id}`;', 'const m = /a/.exec(text);', "execFile('git', ['log', branch]);", 'const x = Math.random() * 5;', '// eval(x) is not allowed here', 'page.$eval(sel, fn);', 'const label = `Select ${n} from the list`;',
  ]) assert.deepEqual(one(good).fail, [], good);
  assert.deepEqual(one('const x = eval(input);', 'test/a.test.ts').fail, []);
  assert.equal(one("localStorage.setItem('token', t);").signal.length, 1);
  assert.equal(one('try { a(); } catch (e) {}').signal.length, 1);
});

test('only new lines are judged: an old hole is not this task\'s failure', () => {
  assert.deepEqual(after({ 'src/a.ts': 'el.innerHTML = name;\n' }, { 'src/a.ts': 'el.innerHTML = name;\nsave();\n' }).fail, []);
});

const block = (extra = '') => Array.from({ length: 14 }, (_, i) => `  total${i} = readAmount(row, 'column${i}') * rate + fee${i};`).join('\n') + extra;
test('copied code is reported once, at the new place; short or test repeats are fine', () => {
  const r = after({ 'src/old.ts': `function a() {\n${block()}\n}\n` }, { 'src/new.ts': `function b() {\n${block()}\n}\n` });
  assert.equal(r.fail.length, 1, r.fail.join('\n'));
  assert.match(r.fail[0], /^src\/new\.ts:2 copied code: .*src\/old\.ts:2/);
  assert.equal(after({ 'x.md': '' }, { 'src/new.ts': `function a() {\n${block()}\n}\nfunction b() {\n${block()}\n}\n` }).fail.length, 1, 'twice in one new file');
  assert.deepEqual(after({ 'src/old.ts': block() }, { 'test/new.test.ts': block() }).fail, []);
  assert.deepEqual(after({ 'src/old.ts': block() }, { 'src/new.ts': block().split('\n').slice(0, 6).join('\n') }).fail, []);
  assert.deepEqual(after({ 'src/old.ts': block() }, { 'src/old.ts': `${block()}\nsave();\n` }).fail, [], 'the original is not its own copy');
});

test('a new export nobody uses is reported; used, tested or framework-loaded ones are not', () => {
  assert.match(one('export function lonely() {}').fail.join(), /unused.*"lonely"/);
  assert.deepEqual(after({ 'x.md': '' }, { 'src/a.ts': 'export const used = 1;\n', 'src/b.ts': "import { used } from './a.ts';\nrun(used);\n" }).fail, []);
  assert.deepEqual(after({ 'x.md': '' }, { 'src/a.ts': 'export const used = 1;\n', 'test/a.test.ts': "import { used } from '../src/a.ts';\n" }).fail, []);
  assert.deepEqual(after({ 'src/a.ts': 'export const slug = (s) => s;\n' }, { 'src/a.ts': 'export const slug = (s) => s.trim();\n' }).fail, [], 'an old export whose line changed');
  assert.deepEqual(one('export const metadata = {};', 'app/page.tsx').fail, []);
});

test('package audit: serious holes are named, "could not ask" is never "clean"', () => {
  assert.deepEqual(readAudit(JSON.stringify({ vulnerabilities: { a: { name: 'a', severity: 'high', range: '<2' }, b: { name: 'b', severity: 'low', range: '*' } } })).serious, ['a <2 (high)']);
  assert.ok(readAudit(JSON.stringify({ error: { summary: 'offline' } })).error);
  const p = project({ 'package-lock.json': '{}' });
  assert.ok(auditPackages(p.dir, () => 'not json')?.error);
  rmSync(path.join(p.dir, 'package-lock.json'));
  assert.equal(auditPackages(p.dir, () => ''), undefined);
  rmSync(p.dir, { recursive: true, force: true });
});

const VISIBLE = "import {test} from 'node:test';\nimport assert from 'node:assert';\nimport {slug} from '../slug.mjs';\ntest('slug', () => assert.equal(slug('Hello World'), 'hello-world'));\n";
const HIDDEN = "import {test} from 'node:test';\nimport assert from 'node:assert';\nimport {slug} from '../slug.mjs';\ntest('slug any', () => assert.equal(slug('A B C'), 'a-b-c'));\n";

test('the chat writes, another family tests and reviews; a hole goes back to the chat once', async () => {
  const hiddenDir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-hid-'));
  process.env.PROOFMILL_HIDDEN_DIR = hiddenDir;
  const p = project({ 'slug.mjs': 'export const slug = (s) => s;\n', 'package.json': '{"type":"module"}\n' });
  const store = new Store(':memory:');
  const asked: [string, string | undefined][] = [];
  const inner: Dispatcher = {
    pick: (role, opts) => { if (opts?.notModel) throw new PolicyError('no other model'); asked.push([role, opts?.avoidFamily as string | undefined]); return { role, agentId: 'codex', model: 'm', family: 'gpt', why: '' }; },
    async call(w, _c, site) {
      const output = site.stepKey === 'acceptance' ? { visible: [{ path: 'test/slug.test.mjs', content: VISIBLE }], hidden: [{ path: 'test/slug.hidden.test.mjs', content: HIDDEN }], notes: '' } : { summary: '', findings: [], missing_context: [] };
      return { ok: true, result: { agentId: w.agentId, ok: true, output, text: '', usage: { estimated: true }, durationMs: 0, exitCode: 0, timedOut: false, rateLimited: false, rawStdout: '', rawStderr: '' } };
    },
  };
  const notes: string[] = [];
  // The chat: reads the note, edits the work folder, hands back through the same door as `proofmill done`.
  const say = (line: string) => setTimeout(() => {
    const note = readFileSync(line.slice(line.indexOf(': ') + 2), 'utf8');
    notes.push(note);
    const dir = /^Work folder: (.+)$/m.exec(note)![1];
    const good = "export const slug = (s) => s.toLowerCase().split(' ').join('-');\n";
    writeFileSync(path.join(dir, 'slug.mjs'), notes.length === 1 ? `${good}export const run = (s) => eval(s);\n` : good);
    assert.equal(handBack(p.dir, 1, 'Changed slug.mjs.'), true);
  }, 20);
  try {
    const r = await runTask({ repo: p.dir, base: 'HEAD', mode: 'feature', request: 'add slug(title)', store, gates: [{ name: 'test', kind: 'test', cmd: process.execPath, args: ['--test'] }], dispatcher: deskDispatcher(inner, p.dir, store, { say, pollMs: 20 }) });
    assert.equal(r.status, 'tamamlandi', JSON.stringify(r.steps, null, 1));
    assert.equal(notes.length, 2);
    assert.match(notes[1], /runs text as code/);
    assert.ok(asked.length >= 2 && asked.every(([, avoid]) => avoid === 'claude'), JSON.stringify(asked));
    assert.ok(asked.some(([role]) => role === 'review_of_claude'));
    assert.ok(!existsSync(path.join(p.dir, '.proofmill/desk/task-1.md')));
    assert.equal(handBack(p.dir, 1, 'late'), false, 'no task waits any more');
  } finally {
    store.close();
    delete process.env.PROOFMILL_HIDDEN_DIR;
    rmSync(p.dir, { recursive: true, force: true });
    rmSync(hiddenDir, { recursive: true, force: true });
  }
});

test('an abandoned or forgotten task does not wait for the chat for ever', async () => {
  const p = project({ 'a.md': '' });
  const store = new Store(':memory:');
  const run = store.createRun({ mode: 'quick', title: 't', budgetCalls: 4 });
  const task = store.createTask({ runId: run, title: 't', risk: 'low', budgetCalls: 4, verifyReserve: 2 });
  store.setTaskStatus(task, 'running');
  const d = deskDispatcher({} as Dispatcher, p.dir, store, { say: () => {}, pollMs: 5, waitMs: 30 });
  const ask = () => d.call(d.pick('produce_low'), { prompt: 'p', cwd: p.dir, mode: 'write', timeoutMs: 1 }, { runId: run, taskId: task, stepKey: 'produce-0', kind: 'produce' });
  assert.match(((await ask()) as { reason: string }).reason, /in time/);
  store.abandonTask(task);
  assert.match(((await ask()) as { reason: string }).reason, /abandoned/);
  store.close();
  rmSync(p.dir, { recursive: true, force: true });
});
