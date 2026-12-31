// The task engine: small changes, the second reviewer, and robot flows written before the code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NODE_TEST, type Handler, write, GENERAL, acceptanceHandler, HIDDEN, IMAGINED, ROBOT, SPACES, VISIBLE, noFindings, run, BASE_FILES } from './task-kit.ts';

// ── Small-change path (axis S / UAEF size × risk) ──

test('S: a small low-risk change skips the review, checks still run', async () => {
  const files = { ...BASE_FILES, 'test/slug.test.mjs': "import {test} from 'node:test';\ntest('a', () => {});\n" };
  const { report, calls } = await run('quick', files, {
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; },
  }, { size: 'S' });
  assert.equal(report.status, 'tamamlandi', JSON.stringify(report.steps, null, 1));
  assert.deepEqual(calls, ['produce-0']);
  assert.ok(report.steps.some((s) => s.step === 'final' && s.ok));
});

test('S: a change that turns out bigger than small gets the review anyway', async () => {
  const files = { ...BASE_FILES, 'test/slug.test.mjs': "import {test} from 'node:test';\ntest('a', () => {});\n" };
  const { report, calls } = await run('quick', files, {
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); write(c.cwd, 'a.mjs', 'const a = 1;\n'); write(c.cwd, 'b.mjs', 'const b = 1;\n'); return { text: 'done' }; },
    review: noFindings,
  }, { size: 'S' });
  assert.equal(report.status, 'tamamlandi');
  assert.deepEqual(calls, ['produce-0', 'review']);
  assert.ok(report.steps.some((s) => s.step === 'size' && /not treated as small/.test(s.note)));
});

test('S review fix: lines starting with "++" still count toward the size bound', async () => {
  const files = { ...BASE_FILES, 'test/slug.test.mjs': "import {test} from 'node:test';\ntest('a', () => {});\n" };
  const big = Array.from({ length: 81 }, (_, i) => `++ ${i}`).join('\n');
  const { report, calls } = await run('quick', files, {
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); write(c.cwd, 'notes.txt', big + '\n'); return { text: 'done' }; },
    review: noFindings,
  }, { size: 'S' });
  assert.deepEqual(calls, ['produce-0', 'review']);
  assert.ok(report.steps.some((s) => s.step === 'size' && /not treated as small/.test(s.note)));
});

test('S review fix: a small change touching a high-risk path is reviewed', async () => {
  const files = { ...BASE_FILES, 'test/slug.test.mjs': "import {test} from 'node:test';\ntest('a', () => {});\n" };
  const { calls } = await run('quick', files, {
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); write(c.cwd, 'auth.mjs', 'const x = 1;\n'); return { text: 'done' }; },
    review: noFindings,
  }, { size: 'S' });
  assert.ok(calls.includes('review'));
});

// ── Two reviewers on high risk ──

test('high risk: a second, security-lens review runs; its new findings join the first', async () => {
  const prompts: string[] = [];
  const { report, calls } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; },
    'review-security': (c) => { prompts.push(c.prompt); return { output: { summary: 's', findings: [{ severity: 'low', file: 'slug.mjs', line: 1, claim: 'no input length limit', evidence: 'slug.mjs:1', fix: 'cap length' }], missing_context: [] } }; },
    review: noFindings,
  }, { risk: 'high' });
  assert.ok(calls.includes('review') && calls.includes('review-security'), calls.join(','));
  assert.match(prompts[0], /security and data safety/);
  assert.equal(report.findings.length, 1);
  assert.ok(report.steps.some((s) => s.step === 'review-security' && s.ok && /1 new/.test(s.note)));
});

test('high risk: when the security review is unavailable the task waits for the owner', async () => {
  const { report } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; },
    'review-security': () => ({ fail: 'agy unavailable' }),
    review: noFindings,
  }, { risk: 'high' });
  assert.equal(report.status, 'beklemede');
  assert.ok(report.asks.some((a) => /only one review/.test(a)));
});

test('medium risk: one review only', async () => {
  const { calls } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; },
    review: noFindings,
  }, { risk: 'medium' });
  assert.ok(!calls.includes('review-security'));
});

test('high risk: the same claim twice counts once; a different claim at the same line is kept', async () => {
  const dup = { severity: 'low', file: 'slug.mjs', line: 1, claim: 'a', evidence: 'slug.mjs:1', fix: 'x' };
  const { report } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; },
    'review-security': () => ({ output: { summary: 's', findings: [dup, { ...dup, claim: ' A ' }, { ...dup, claim: 'b' }], missing_context: [] } }),
    review: noFindings,
  }, { risk: 'high' });
  assert.deepEqual(report.findings.map((f) => f.claim).sort(), ['a', 'b']);
});

test('high risk: the same claim rated higher by the second reviewer keeps the higher rating', async () => {
  const f = { severity: 'low', file: 'slug.mjs', line: 1, claim: 'unsafe', evidence: 'slug.mjs:1', fix: 'x' };
  const { report } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; },
    // Handlers match by step prefix in order, so the longer name comes first.
    'review-security': () => ({ output: { summary: 's', findings: [{ ...f, severity: 'critical' }, { ...f, severity: 'medium' }], missing_context: [] } }),
    review: () => ({ output: { summary: 's', findings: [f], missing_context: [] } }),
  }, { risk: 'high' });
  assert.deepEqual(report.findings.map((x) => x.severity), ['critical'], JSON.stringify(report.steps.map((s) => [s.step, s.ok, s.note])));
});

// ── Two models argue: over the tests, and over what neither review could prove ──

const talk = { risk: 'medium' as const, third: true };
/** The critic of the tests and a second full review are paid for only here. */
const costly = { risk: 'high' as const, third: true };
const good: Handler = (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; };
const nothing: Handler = () => ({ output: { points: [] } });
const report1 = (over: object): Handler => () => ({ output: { summary: 's', missing_context: [], findings: [{ severity: 'high', file: 'slug.mjs', line: 1, claim: 'double spaces give two dashes', evidence: 'slug.mjs:1', fix: 'collapse', test: { path: '', content: '' }, ...over }] } });
const verdict = (over: object): Handler => (c) => ({ output: { verdicts: [{ id: Number(/id (\d+)/.exec(c.prompt)![1]), stands: false, reason: 'the request never says so', test: { path: '', content: '' }, ...over }] } });

test('tests: a second model says what they forgot; the writer adds it, but may not weaken or reveal a hidden test', async () => {
  const seen: string[] = [];
  const extra = VISIBLE.replaceAll('slug turns a title into a url part', 'empty title').replace("slug('Hello World'), 'hello-world'", "slug(''), ''");
  const { report, calls, branchFile } = await run('feature', BASE_FILES, {
    'tests-critic': (c, w) => { seen.push(w.family, c.prompt); return { output: { points: [{ kind: 'missing', where: 'slug', problem: 'empty title', from: 'lowercase words' }, { kind: 'wrong', where: 'x', problem: 'y', from: 'z' }] } }; },
    'tests-answer': (c, w) => {
      seen.push(w.family, c.prompt);
      return { output: { answers: [{ accepted: true, why: 'yes' }, { accepted: false, why: 'the request asks for it' }], visible: [
        { path: 'test/slug.test.mjs', content: "import {test} from 'node:test';\ntest('slug turns a title into a url part', () => {});\n" },
        { path: 'test/slug.empty.test.mjs', content: extra },
        { path: 'test/slug.hidden.test.mjs', content: HIDDEN + '// more\n' },
      ], hidden: [] } };
    },
    acceptance: acceptanceHandler,
    produce: (c) => { assert.match(c.prompt, /slug\.empty/); assert.doesNotMatch(c.prompt, /slug\.hidden|Proofmill Rocks/); return good(c, undefined!, undefined!); },
    review: noFindings,
  }, costly);
  assert.equal(report.status, 'tamamlandi', JSON.stringify(report.steps, null, 1));
  assert.deepEqual(calls, ['acceptance', 'tests-critic', 'tests-answer', 'produce-0', 'review', 'review-security']);
  assert.deepEqual([seen[0], seen[2]], ['claude', 'gemini'], 'the critic is neither the writer of the tests nor of the code');
  assert.match(seen[1], /hidden: test\/slug\.hidden/);
  assert.equal(branchFile('test/slug.test.mjs'), VISIBLE);
  const notes = report.steps.map((s) => s.note).join('\n');
  assert.match(notes, /not used: it makes fewer checks/);
  assert.match(notes, /2 point\(s\) by claude, 1 accepted by the writer; rejected: the request asks for it/);
});

test('tests: a critic that fails or finds nothing changes nothing; below high risk nobody is asked', async () => {
  for (const critic of [nothing, () => ({ fail: 'limit' })] as Handler[]) {
    const { report, calls } = await run('feature', BASE_FILES, { 'tests-critic': critic, acceptance: acceptanceHandler, produce: good, review: noFindings }, costly);
    assert.equal(report.status, 'tamamlandi', JSON.stringify(report.steps, null, 1));
    assert.ok(calls.includes('tests-critic') && !calls.includes('tests-answer'));
  }
  const medium = await run('feature', BASE_FILES, { acceptance: acceptanceHandler, produce: good, review: noFindings }, talk);
  assert.deepEqual(medium.calls, ['acceptance', 'produce-0', 'review']);
  const files = { ...BASE_FILES, 'test/a.test.mjs': "import {test} from 'node:test';\ntest('a', () => {});\n" };
  const small = await run('quick', files, { produce: good, review: noFindings }, { risk: 'low', third: true });
  assert.deepEqual(small.calls, ['produce-0', 'review']);
});

test('review: what one reviewer could not prove, the other proves with a test, and only that changes the code', async () => {
  const judges: string[] = [];
  const { report, calls } = await run('feature', BASE_FILES, {
    'tests-critic': nothing, acceptance: acceptanceHandler, produce: good,
    rebut: (c, w, s) => { judges.push(w.family); return verdict({ stands: true, reason: 'A  B', test: SPACES })(c, w, s); },
    'finding-fix': (c) => { write(c.cwd, 'slug.mjs', "export const slug = (s) => s.toLowerCase().split(/ +/).join('-');\n"); return { text: 'done' }; },
    review: report1({}),
  }, talk);
  assert.equal(report.status, 'tamamlandi', JSON.stringify(report.steps, null, 1));
  assert.deepEqual(judges, ['claude'], 'nobody judges their own finding');
  assert.deepEqual(report.findings.map((f) => f.status), ['dogrulandi']);
  assert.ok(calls.includes('finding-fix'));
});

test('review: a finding is closed only when its own test passes and the other model refutes it; a vote is not enough', async () => {
  const base = { 'tests-critic': nothing, acceptance: acceptanceHandler, produce: good, rebut: verdict({}) };
  const closed = await run('feature', BASE_FILES, { ...base, review: report1({ test: IMAGINED }) }, talk);
  assert.equal(closed.report.status, 'tamamlandi', JSON.stringify(closed.report.steps, null, 1));
  assert.match(closed.report.steps.map((s) => s.note).join('\n'), /is dropped: its own test passes and the other reviewer refutes it: the request never says so/);
  const open = await run('feature', BASE_FILES, { ...base, review: report1({}) }, talk);
  assert.equal(open.report.status, 'beklemede');
  assert.match(open.report.asks.join(), /the other reviewer disagrees: the request never says so/);
});

test('review: a finding both reviewers made on their own is not argued over', async () => {
  const { report, calls } = await run('feature', BASE_FILES, { 'tests-critic': nothing, acceptance: acceptanceHandler, produce: good, review: report1({}) }, costly);
  assert.equal(report.findings.length, 1);
  assert.ok(!calls.includes('rebut'));
  assert.equal(report.status, 'beklemede');
});

test('the models stop arguing once most of the token cap is used; the work goes on', async () => {
  const { report, calls } = await run('feature', BASE_FILES, { acceptance: (c, w, s) => ({ ...acceptanceHandler(c, w, s), tokens: 370_000 }), produce: good, review: noFindings }, costly);
  assert.equal(report.status, 'tamamlandi', JSON.stringify(report.steps, null, 1));
  assert.deepEqual(calls, ['acceptance', 'produce-0', 'review', 'review-security'], 'the security review is no argument: it is required');
  assert.match(report.steps.map((s) => s.note).join('\n'), /no second opinion: 370000 of 600000/);
});

// ── Robot flows written with the tests ──

const PLAY = { static: '.', flows: [{ name: 'acilis', steps: [{ expect: 'Merhaba' }] }] };
const APP = { ...BASE_FILES, 'test/a.test.mjs': "import {test} from 'node:test';\ntest('a', () => {});\n", 'screen.txt': 'Merhaba\n', 'proofmill.play.json': JSON.stringify(PLAY), 'docs/proofmill/plan.md': 'Düğme: Kaydet\n' };
const flow = (name: string, expect: string) => ({ name, covers: '', steps: [{ do: 'tap', target: 'Kaydet', text: '' }, { do: 'expect', target: expect, text: '' }] });
const flowsOnly = (...flows: unknown[]): Handler => () => ({ output: { visible: [], hidden: [], flows, notes: '' } });
const screen = { risk: 'low' as const, ui: true, gates: [NODE_TEST, ROBOT] };

test('screen task: another family writes the robot flows first; old ones stay; the producer must satisfy them', async () => {
  let asked = '';
  const { report, calls, branchFile } = await run('feature', APP, {
    acceptance: (c, w, s) => { asked = c.prompt; return flowsOnly(flow('acilis', 'baska'), flow('kaydet', 'Kaydedildi'))(c, w, s); },
    'produce-0': (c) => { assert.match(c.prompt, /robot_flows[\s\S]*Kaydedildi/); write(c.cwd, 'screen.txt', 'Merhaba\n'); write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; },
    'produce-1': (c) => { write(c.cwd, 'screen.txt', 'Merhaba Kaydedildi\n'); return { text: 'done' }; },
    review: noFindings,
  }, screen);
  assert.equal(report.status, 'tamamlandi', JSON.stringify(report.steps, null, 1));
  assert.deepEqual(calls, ['acceptance', 'produce-0', 'produce-1', 'review']);
  assert.match(asked, /Düğme: Kaydet/);
  assert.deepEqual(JSON.parse(branchFile('proofmill.play.json')).flows, [...PLAY.flows, { name: 'kaydet', steps: [{ tap: 'Kaydet' }, { expect: 'Kaydedildi' }] }]);
});

test('screen task: flows that already pass, or check nothing, do not count; the producer may not edit them', async () => {
  for (const useless of [flow('zaten', 'Merhaba'), { name: 'bos', covers: '', steps: [{ do: 'tap', target: 'x', text: '' }] }]) {
    const r = await run('feature', APP, { acceptance: flowsOnly(useless) }, screen);
    assert.equal(r.report.status, 'beklemede', JSON.stringify(r.report.steps));
    assert.deepEqual(r.calls, ['acceptance']);
  }
  const cheat = await run('feature', APP, {
    acceptance: flowsOnly(flow('kaydet', 'Kaydedildi')),
    produce: (c) => { write(c.cwd, 'proofmill.play.json', JSON.stringify(PLAY)); return { text: 'done' }; },
  }, screen);
  assert.equal(cheat.report.status, 'beklemede');
  assert.match(cheat.report.steps.map((s) => s.note).join(' '), /test lock broken/);
});
