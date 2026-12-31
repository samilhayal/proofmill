// Idea, research, plan check and look, with scripted answers. No model and no network.
import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { finish } from '../src/agents/run.ts';
import { codexAdapter } from '../src/agents/codex.ts';
import { Store } from '../src/store/db.ts';
import { Ledger } from '../src/store/ledger.ts';
import { ideaStep, linkState, lookStep, makeStep, planCheckStep, publicAddress, publicUrl, researchStep, type StepContext } from '../src/engine/steps.ts';
import { PolicyError } from '../src/router/policy.ts';
import { policyDispatcher, type Worker, type WorkerCall } from '../src/engine/dispatch.ts';
import { fakeAdapter } from '../src/agents/fake.ts';

const at = (v: unknown, call: WorkerCall) => (typeof v === 'function' ? (v as (c: WorkerCall) => unknown)(call) : v);
async function withStep(answers: Record<string, unknown>, fn: (c: StepContext, calls: { w: Worker; call: WorkerCall }[]) => Promise<void>) {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'proofmill-steps-'));
  const store = new Store(':memory:');
  const calls: { w: Worker; call: WorkerCall }[] = [];
  const family: Record<string, string> = { idea_gemini: 'gemini', look: 'claude' };
  try {
    await fn({ repo, store, go: true, dispatcher: {
      pick: (role) => {
        if (role === 'second_eye' && !answers[role]) throw new PolicyError('no other model');
        return { role, agentId: family[role] === 'gemini' ? 'agy' : family[role] ?? 'codex', model: 'm', family: family[role] ?? 'gpt', why: '' };
      },
      async call(w, call) {
        calls.push({ w, call });
        assert.ok(existsSync(call.cwd) && !call.cwd.startsWith(repo), 'steps never run inside the project');
        const output = at(answers[w.role], call);
        if (output === undefined) return { ok: false, reason: 'no answer' };
        return { ok: true, result: { agentId: w.agentId, ok: true, output, text: '', usage: { estimated: true }, durationMs: 0, exitCode: 0, timedOut: false, rateLimited: false, rawStdout: '', rawStderr: '' } };
      },
    } }, calls);
  } finally {
    store.close();
    rmSync(repo, { recursive: true, force: true });
  }
}
const idea = { obvious: ['liste'], eyes: [{ who: 'Emekli Ayla', wants: 'sakinlik' }], directions: [], why_nobody_uses_it: 'k', what: 'w', why_now: 'n', hook: 'h', first_minute: 'f', comes_back_because: 'c', smallest_version: ['s'], not_in_first_version: [], biggest_risk: 'r', cheapest_test_of_risk: 't', owner_decisions: [] };

const voice = (name: string) => (call: WorkerCall) => (call.prompt.includes('<your_answer>') ? { objections: [{ to: 'x', objection: 'o', evidence: 'e' }], taken: [], changed_my_mind: 'm', still_disagree: [{ question: 'Üyelik olsun mu?', options: ['evet', 'hayır'], mine: 'hayır', why: 'y' }], fooling: [{ bias: 'one good example', words: 'my friend loved it', test: 'ask five strangers' }], mistake_if: 'nobody returns', verdict: 'change', verdict_why: 'no reason to return', improved: { ...idea, what: `${name}-son` } } : { ...idea, what: `${name}-ilk` });

test('idea: two families answer apart, then argue once over every answer; a missing one is reported', async () => {
  await withStep({ idea_gpt: voice('gpt'), idea_gemini: voice('gemini') }, async (c, calls) => {
    const r = await ideaStep(c, 'bir oyun', '', 'claude-fikri');
    assert.equal(r.ok, true);
    assert.deepEqual(r.files.map((f) => path.basename(f)), ['argument-gemini.md', 'argument-gpt.md', 'idea-gemini.md', 'idea-gpt.md']);
    assert.equal(calls.length, 4);
    assert.equal(calls[0].call.prompt, calls[1].call.prompt);
    assert.doesNotMatch(calls[0].call.prompt, /claude-fikri|-ilk/, 'the first round is blind');
    const second = calls.slice(2).find((x) => x.w.family === 'gpt')!.call.prompt;
    const [own, others] = second.split('<other_answers>\n').slice(-2);
    assert.match(own, /gpt-ilk/);
    assert.match(others, /gemini-ilk/);
    assert.match(others, /claude-fikri/);
    assert.doesNotMatch(others, /gpt-ilk/);
    assert.doesNotMatch(others, /^## (gpt|gemini|claude)|agy|codex/m, 'nobody is told who wrote what');
    assert.match(r.lines.join(), /without agreement.*Üyelik olsun mu/);
    assert.match(r.lines.join(), /honest verdict: change \(no reason to return\).*one good example.*ask five strangers/);
    assert.match(readFileSync(path.join(c.repo, 'docs/proofmill/argument-gpt.md'), 'utf8'), /Honest verdict: change[\s\S]*mistake if: nobody returns[\s\S]*gpt-son/);
    assert.ok(calls.every((x) => x.call.toolFree));
  });
  await withStep({ idea_gpt: idea }, async (c, calls) => {
    const r = await ideaStep(c, 'bir oyun');
    assert.equal(calls.length, 2, 'nobody to argue with: no second round');
    assert.equal(r.ok, false);
    assert.equal(r.files.length, 1);
  });
});

test('a dry run calls nothing and writes nothing', async () => {
  await withStep({}, async (c, calls) => {
    const dry = { ...c, go: false };
    const cache = path.join(c.repo, 'cache');
    for (const r of [await ideaStep(dry, 'x'), await planCheckStep(dry, 'plan'), await researchStep(dry, 'fikir', 'soru', { dir: cache })]) assert.ok(r.planned.every((p) => p.expectedInput > 0));
    assert.equal(calls.length, 0);
    assert.deepEqual(readdirSync(c.repo), []);
  });
});

test('research: dead links are marked, design rules are kept, the same question is not asked twice', async () => {
  const finding = (url: string) => ({ finding: 'f', url, date: '2026-12-01', opened: true, changes_decision: 'd' });
  await withStep({ research: { answer: 'a', findings: [finding('https://a.example/x'), finding('https://b.example/y'), finding('http://127.0.0.1/z')], rules: ['Tek vurgu rengi'], still_unknown: [] } }, async (c, calls) => {
    const asked: string[] = [];
    const get = (async (u: URL) => { asked.push(String(u)); return new Response('', { status: String(u).includes('b.example') ? 404 : 200 }); }) as unknown as typeof fetch;
    const o = { dir: path.join(c.repo, 'cache'), get };
    const r = await researchStep(c, 'tasarim', 'Kelime oyunu nasıl görünmeli?', o);
    assert.equal(calls[0].call.web, true);
    assert.equal(calls[0].call.toolFree, false);
    assert.ok(calls[0].call.maxToolCalls! > 0);
    assert.match(r.lines.join(), /2 finding\(s\) have a link that does not open/);
    assert.ok(!asked.some((u) => u.includes('127.0.0.1')), 'a local address is never opened');
    assert.match(readFileSync(path.join(c.repo, 'docs/proofmill/design.md'), 'utf8'), /Tek vurgu rengi/);
    const again = await researchStep(c, 'tasarim', 'kelime oyunu  nasıl görünmeli?', o);
    assert.equal(calls.length, 1);
    assert.match(again.lines.join(), /the saved result/);
    const rules = path.join(c.repo, 'docs/proofmill/design.md');
    writeFileSync(rules, 'elle düzeltildi');
    await researchStep({ ...c, go: false }, 'tasarim', 'Kelime oyunu nasıl görünmeli?', o);
    assert.equal(readFileSync(rules, 'utf8'), 'elle düzeltildi', 'a dry run writes nothing, cached or not');
  });
});

test('links: only public https names; a refusal is not proof of a fake; redirects are checked again', async () => {
  for (const u of ['http://a.com', 'https://localhost/x', 'https://10.0.0.1/', 'https://[::1]/', 'https://u:p@a.com', 'https://a.com:8443/', 'https://nas.local/', 'file:///c:/x', 'x']) assert.equal(publicUrl(u), undefined, u);
  assert.ok(publicUrl('https://github.com/a/b'));
  for (const ip of ['10.1.1.1', '127.0.0.1', '169.254.169.254', '192.168.1.1', '172.20.0.1', '100.64.0.1', '0.0.0.0', '::1', '::ffff:10.0.0.1', 'fe80::1', 'fd00::1', '2002:a00:1::', 'x']) assert.equal(publicAddress(ip), false, ip);
  for (const ip of ['140.82.121.4', '2606:4700::1111']) assert.equal(publicAddress(ip), true, ip);
  const answer = (status: number, location?: string) => (async () => new Response(null, { status, headers: location ? { location } : {} })) as unknown as typeof fetch;
  assert.equal(await linkState('https://a.com', answer(403)), 'bakilamadi');
  assert.equal(await linkState('https://a.com', answer(410)), 'acilmiyor');
  assert.equal(await linkState('https://a.com', answer(302, 'http://127.0.0.1/')), 'bakilamadi');
});

test('plan check: "ready" with open gaps is not ready', async () => {
  const gap = { where: 'Kurallar', gap: 'eşitlik ne olur', guess_risk: 'yeniden yazım', who_decides: 'owner', suggestion: 'erken bitiren kazanır' };
  await withStep({ plan_check: { ready: true, gaps: [gap] } }, async (c) => {
    const r = await planCheckStep(c, 'plan');
    assert.equal(r.ok, false);
    assert.match(r.lines.join('\n'), /no second eye[\s\S]*^USER · Kurallar/m);
  });
  await withStep({ plan_check: { ready: true, gaps: [] } }, async (c) => assert.equal((await planCheckStep(c, 'plan')).ok, true));
});

test('plan check: two models look apart; a gap either finds keeps it open; the planner answers once', async () => {
  const gap = { where: 'Skor', gap: 'eşitlik ne olur', guess_risk: 'r', who_decides: 'planner', suggestion: 's' };
  const clean = { ready: true, gaps: [] };
  await withStep({ plan_check: clean, second_eye: { ready: false, gaps: [gap] } }, async (c, calls) => {
    const r = await planCheckStep(c, 'plan');
    assert.equal(r.ok, false);
    assert.equal(r.planned.length, 2);
    assert.equal(calls[0].call.prompt, calls[1].call.prompt, 'neither is told what the other said');
    assert.match(r.lines[0], /^plan · Skor/);
    const again = await planCheckStep(c, 'plan', { answers: 'Skor: gerek yok' });
    assert.match(calls[2].call.prompt, /<answers>\nSkor: gerek yok/);
    assert.match(again.lines.join('\n'), /^USER · Skor[\s\S]*do not agree/);
  });
  await withStep({ plan_check: clean, second_eye: clean }, async (c) => assert.equal((await planCheckStep(c, 'plan')).ok, true));
  // The second one is out: the first one's word stands, and the gap in the check is reported.
  await withStep({ plan_check: clean, second_eye: () => undefined }, async (c) => {
    const r = await planCheckStep(c, 'plan');
    assert.equal(r.ok, true);
    assert.match(r.lines.join(), /only the first reviewer/);
  });
});

test('look: a picture nobody opened, or a serious issue, is not a pass', async () => {
  const run = (answer: unknown) => new Promise<boolean>((done, fail) => {
    withStep({ look: answer }, async (c, calls) => {
      const shots = ['a.png', 'b.png'].map((n) => { const f = path.join(c.repo, n); writeFileSync(f, 'x'); return f; });
      const r = await lookStep(c, shots, { plan: 'p' });
      assert.deepEqual(calls[0].call.images?.map((i) => path.basename(i)), ['a.png', 'b.png']);
      done(r.ok);
    }).catch(fail);
  });
  assert.equal(await run({ screens_seen: ['a.png'], issues: [] }), false);
  assert.equal(await run({ screens_seen: ['a.png', 'b.png'], issues: [{ screen: 'a.png', severity: 'should_fix', problem: 'p', rule: 'r', fix: 'f' }] }), false);
  assert.equal(await run({ screens_seen: ['a.png', 'b.png'], issues: [{ screen: 'a.png', severity: 'minor', problem: 'p', rule: 'r', fix: 'f' }] }), true);
});

test('a step call is counted without a task', async () => {
  const store = new Store(':memory:');
  try {
    const d = policyDispatcher(store, { approved: true, pools: {}, roles: { plan_check: { use: [{ agent: 'f', model: 'm' }], why: '' } } }, [fakeAdapter('f', 'gpt', () => ({ answer: JSON.stringify({ ready: true, gaps: [] }) }))], new Ledger(':memory:'));
    const repo = mkdtempSync(path.join(os.tmpdir(), 'proofmill-steps-'));
    const r = await planCheckStep({ repo, store, dispatcher: d, go: true }, 'plan');
    rmSync(repo, { recursive: true, force: true });
    assert.equal(r.ok, true, r.lines.join());
    assert.equal((store.db.prepare("SELECT count(*) AS n FROM calls WHERE status = 'done'").get() as { n: number }).n, 1);
  } finally {
    store.close();
  }
});

test('make: files are written only when every item came back; nothing is replaced or put outside', async () => {
  await withStep({ text: { texts: ['bir', 'iki'] }, image: 'done' }, async (c, calls) => {
    const two = [{ out: 'metin/a.txt', request: 'x' }, { out: 'metin/b.txt', request: 'y' }];
    const r = await makeStep(c, 'metin', two, { plan: 'PLAN' });
    assert.equal(r.ok, true, r.lines.join());
    assert.equal(readFileSync(path.join(c.repo, 'metin/b.txt'), 'utf8'), 'iki\n');
    assert.match(calls[0].call.prompt, /PLAN/);
    await assert.rejects(makeStep(c, 'metin', two), /already exists/);
    const short = await makeStep(c, 'metin', [{ out: 'c.txt', request: 'x' }]);
    assert.deepEqual([short.ok, existsSync(path.join(c.repo, 'c.txt'))], [false, false]);
    for (const out of ['../x.png', '.git/x.png', '.GIT/x.png', 'Node_Modules/x.png', 'C:/x.png']) await assert.rejects(makeStep(c, 'gorsel', [{ out, request: 'x' }]), /not allowed/);
    await assert.rejects(makeStep(c, 'gorsel', [{ out: 'x.jpg', request: 'x' }]), /saved as \.png/);
    const none = await makeStep(c, 'gorsel', [{ out: 'x.png', request: 'x' }]);
    assert.match(none.lines[0], /1 asked for, 0 came/);
    assert.equal(calls.at(-1)!.call.draw, true);
    const dry = await makeStep({ ...c, go: false }, 'gorsel', [{ out: 'x.png', request: 'x' }]);
    assert.equal(dry.planned.length, 1);
  });
});

test('make: pictures the CLI drew into its own folder reach the result', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'proofmill-draw-'));
  try {
    const dir = path.join(home, 'generated_images', 't1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'a.png'), 'x');
    const stdout = [{ type: 'thread.started', thread_id: 't1' }, { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }].map((l) => JSON.stringify(l)).join('\n');
    const run = { stdout, stderr: '', exitCode: 0, timedOut: false, durationMs: 1 } as Parameters<typeof finish>[2];
    const call = { prompt: 'x', cwd: home, timeoutMs: 1000, draw: true } as Parameters<typeof finish>[1];
    assert.deepEqual(finish(codexAdapter('codex', home), call, run).pictures, [path.join(dir, 'a.png')]);
    assert.equal(finish(codexAdapter('codex', home), { ...call, draw: false }, run).pictures, undefined);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
