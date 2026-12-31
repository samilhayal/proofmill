// Tests before code. Feature (medium+): acceptance tests from another family, visible ones in the
// tree (must newly fail), hidden ones stored outside the repository. Debug: a reproduction test
// plus a root cause (must newly fail). Then every test in the tree is locked.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { buildPack } from '../../context/pack.ts';
import { compareToBaseline } from '../../gates/baseline.ts';
import { runGate } from '../../gates/gates.ts';
import { addFlows, FLOWS, type NewFlow } from '../../play/flows.ts';
import { loadPlay, PLAY_FILE } from '../../play/play.ts';
import { assemblePrompt } from '../../context/assemble.ts';
import { loadHidden, saveHidden } from '../../tests/hidden.ts';
import { testRel, writeConfined } from '../../worktree/confined.ts';
import { linkNodeModules, withReadWorktree } from '../../worktree/worktree.ts';
import { applyEdits, type Edit } from '../../tests/edits.ts';
import { noteRed } from '../leftover.ts';
import * as P from '../prompts.ts';
import { weakerThan } from '../../tests/hidden.ts';
import { secondEye, type Worker } from '../dispatch.ts';
import { flowNames, PLAN_FILE, rulesWithoutTest, titlesIn } from '../rules.ts';
import type { StageResult, TaskRun } from '../task-run.ts';
import { TaskError } from '../task-types.ts';

const PLAN_MAX_CHARS = 12_000;
/** One wrong type often shows up on many lines. */
const MAX_TYPE_POINTS = 15;

/** Type errors that only say "the module or name the request asks for is not there yet". */
const NOT_YET = /^TS(2307|2305|2614|2724|2304|7016|2459|2460)$/;
const TSC_ERROR = /^(.+?)[(:](\d+)[,:](\d+)\)?\s*[:-]\s*error (TS\d+): /;

/**
 * The new tests must type-check before they are locked: a locked test with an invented field can
 * never pass (2026-12-28). They are tried in a throwaway copy, hidden ones too, before anybody
 * argues about them, so their writer corrects everything in one answer. Lines about things that do
 * not exist yet are expected. Returns the unexpected errors.
 */
async function typeErrors(t: TaskRun, out: Written): Promise<string[]> {
  const gates = t.gates.filter((g) => g.kind === 'typecheck' && t.baseRuns.get(g.name)?.ok);
  const files = [...out.visible, ...out.hidden];
  if (!gates.length || !files.length) return [];
  const names = files.map((f) => testRel(f.path));
  return withReadWorktree(t.o.repo, t.git(t.dir, ['rev-parse', 'HEAD']).out.trim(), async (wt) => {
    linkNodeModules(wt);
    // A path that is taken is reported where the files are really written, not here.
    for (const [i, f] of files.entries()) if (!existsSync(path.join(wt.dir, names[i]))) writeConfined(wt.dir, names[i], f.content);
    const errors: string[] = [];
    for (const g of gates) {
      const r = runGate(wt.dir, g);
      if (r.ok) continue;
      for (const line of (r.output ?? '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
        const m = TSC_ERROR.exec(line);
        const file = m && !NOT_YET.test(m[4]) && names.find((f) => m[1].replace(/\\/g, '/').endsWith(f));
        if (file) errors.push(`${file}${line.trim().slice(m![1].length)}`.slice(0, 400));
      }
    }
    return [...new Set(errors)];
  });
}

interface Point { kind: string; where: string; problem: string; from: string }

interface Written {
  visible: { path: string; content: string }[];
  hidden: { path: string; content: string }[];
  flows?: NewFlow[];
}

/**
 * "What did you forget?": a second model reads the new tests before they are locked, and their writer
 * accepts or rejects each point once. `out` gets the accepted changes. Rules of the plan that no test
 * carries are points too, raised by the engine itself. Nothing here can stop the task.
 */
async function argueOverTests(t: TaskRun, writer: Worker, out: Written, plan: string, robot: boolean, needTests: boolean): Promise<void> {
  const names = [...out.visible.flatMap((f) => titlesIn(f.content)), ...(out.flows ?? []).map((f) => f.name)];
  const bare: Point[] = rulesWithoutTest(t.rules, names).map((r) => ({ kind: 'missing', where: r.id, problem: `no visible test${robot ? ' or robot flow' : ''} carries ${r.id} in its name: ${r.text}`, from: `rule ${r.id} of the plan` }));
  const context = () => {
    const show = (kind: 'visible' | 'hidden') => out[kind].map((f) => `## ${kind}: ${f.path}\n${f.content}`);
    const tests = [...show('visible'), ...show('hidden'), ...(out.flows?.length ? [`## robot flows\n${JSON.stringify(out.flows)}`] : [])].join('\n\n');
    return [P.section('request', t.o.request), plan, t.decisions, P.section('test_runner', t.runner), P.section('tests', tests), P.section('repo_map', t.map())].filter(Boolean);
  };
  // Only where a mistake is costly (sign-in, payment, data). Elsewhere a wrong test is corrected when it
  // shows (produce.ts): the critic took a sixth of each task's tokens and still missed the wrong ones.
  const argue = needTests && t.risk === 'high' && t.mayArgue('tests-critic');
  const critic = argue ? secondEye(t.dispatcher, t.producer.family, writer) : undefined;
  let seen: Point[] = [];
  let by = 'the engine';
  if (critic && t.mayCheck(critic)) {
    const ask = assemblePrompt({ stepTemplate: P.TEST_CRITIC, context: context().join('\n\n') });
    const { r } = await t.schemaCall('second_eye', () => t.packetCall(ask, P.TEST_CRITIC_SCHEMA), 'tests-critic', 'verify', critic, true);
    if (r.ok) {
      seen = (r.result.output as { points: Point[] }).points;
      by = critic.agentId;
      if (!seen.length) t.log('tests-critic', true, `nothing missing or wrong (${critic.agentId})`);
    }
  } else if (argue) t.log('tests-critic', true, 'no second model here to ask what the tests forgot');

  /** The writer judges the points once; `needed`: without an answer these tests cannot run. */
  const answerTo = async (points: Point[], stepKey: string, needed: boolean) => {
    const list = points.map((p, i) => `${i + 1}. [${p.kind}] ${p.where}: ${p.problem} (from: ${p.from})`).join('\n');
    const reply = assemblePrompt({ stepTemplate: P.TEST_ANSWER, context: [...context(), P.section('points', list)].join('\n\n') });
    const { r } = await t.schemaCall('acceptance_tests', () => t.packetCall(reply, P.testAnswerSchema(robot)), stepKey, 'produce', writer, !needed);
    if (!r.ok) return undefined;
    const answer = r.result.output as Answer;
    takeAnswer(t, out, answer, robot, needTests);
    return answer.answers;
  };

  const errors = needTests ? await typeErrors(t, out) : [];
  const points = [...bare, ...typePoints(errors), ...seen];
  if (!points.length) return;
  const answers = await answerTo(points, 'tests-answer', errors.length > 0);
  if (!answers) t.log('tests-critic', false, `${points.length} point(s) stay unanswered; the tests go on as first written`);
  else {
    const no = answers.filter((x) => !x.accepted);
    t.log('tests-critic', true, `${points.length} point(s) by ${by}${(bare.length || errors.length) && seen.length ? ' and the engine' : ''}, ${answers.length - no.length} accepted by the writer${no.length ? `; rejected: ${no.map((x) => x.why.split('\n')[0]).join(' | ').slice(0, 400)}` : ''}`);
  }
  if (!needTests) return;
  // The answer may bring a new mistake, or miss one: one more, small round for types alone.
  let left = answers ? await typeErrors(t, out) : errors;
  if (left.length && answers) {
    await answerTo(typePoints(left), 'acceptance-types', true);
    left = await typeErrors(t, out);
  }
  // A rule may still have no test the engine can find: said once more, with the reason, before the task stops for it.
  // Not when the writer said no: the plan has to change then.
  const lone = answers && bare.every((_, i) => answers[i]?.accepted) ? rulesWithoutTest(t.rules, [...out.visible.flatMap((f) => titlesIn(f.content)), ...(out.flows ?? []).map((f) => f.name)]) : [];
  if (lone.length) {
    await answerTo(lone.map((r) => ({ kind: 'missing', where: r.id, problem: `still no visible test whose name, a plain string right in test('...'), carries ${r.id}. A name made by a helper, a loop or a template is not found: ${r.text}`, from: `rule ${r.id} of the plan` })), 'tests-rules', false);
    left = await typeErrors(t, out);
  }
  // What is left is no dead end: the producer may still dispute the test (produce.ts).
  if (left.length) t.log('acceptance-types', false, `the new tests still do not type-check: ${left[0]}`);
  else if (errors.length) t.log('acceptance-types', true, `the new tests type-check; ${errors.length} error(s) corrected`);
}

const typePoints = (errors: string[]): Point[] => errors.slice(0, MAX_TYPE_POINTS).map((e) => ({ kind: 'types', where: e.split(/[(:]/)[0], problem: e, from: "the project's type check" }));

type Answer = Written & { answers: { accepted: boolean; why: string }[]; edits?: Edit[] | null };

/** Takes over what the writer changed, as far as no test gets weaker and no hidden one shows up. */
function takeAnswer(t: TaskRun, out: Written, answer: Answer, robot: boolean, needTests: boolean): void {
  if (needTests) takeEdits(t, out, answer.edits ?? []);
  for (const kind of ['visible', 'hidden'] as const) {
    for (const f of needTests ? answer[kind] : []) {
      let rel: string;
      try {
        rel = testRel(f.path);
      } catch (e) {
        t.log('tests-answer', false, `not used: ${(e as Error).message}`);
        continue;
      }
      // A known file stays on its side: a hidden test never becomes visible.
      const old = [...out.visible, ...out.hidden].find((x) => testRel(x.path) === rel);
      const weaker = old && weakerThan(old.content, f.content);
      if (weaker) t.log('tests-answer', false, `the new ${rel} is not used: it ${weaker}`);
      else if (old) old.content = f.content;
      else out[kind].push(f);
    }
  }
  if (robot && answer.flows?.length) out.flows = [...(out.flows ?? []), ...answer.flows.filter((f) => !out.flows?.some((x) => x.name === f.name))];
}

/** Puts the writer's small corrections into the files; one that weakens a test, or does not fit, is left out. */
function takeEdits(t: TaskRun, out: Written, edits: Edit[]): void {
  const known = [...out.visible, ...out.hidden];
  const name = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const p of new Set(edits.map((e) => name(e.path)))) {
    const old = known.find((x) => name(x.path) === p);
    if (!old) { t.log('tests-answer', false, `not used: an edit of ${p}, which is none of the new tests`); continue; }
    const r = applyEdits(old.content, edits.filter((e) => name(e.path) === p));
    if (r.missed.length) t.log('tests-answer', false, `${r.missed.length} edit(s) of ${p} do not fit its text and are not used: ${r.missed[0]}`);
    const weaker = weakerThan(old.content, r.text);
    if (weaker) t.log('tests-answer', false, `the new ${p} is not used: it ${weaker}`);
    else old.content = r.text;
  }
}

/** Adds the writer's robot flows and plays them: true when they fail on the app as it is now. */
function addNewFlows(t: TaskRun, flows: NewFlow[]): boolean {
  const { added, error } = addFlows(t.dir, flows);
  if (!added.length) {
    if (error || flows.length || t.o.ui) t.log('flows', false, error ? `the robot flows could not be used: ${error}` : 'no new robot flow was written');
    return false;
  }
  const gate = t.gates.find((g) => g.kind === 'play');
  const run = gate && t.baseRuns.get(gate.name)?.ok ? runGate(t.dir, gate) : undefined;
  // A robot that could not start proves nothing about the app.
  const red = !!run && !run.ok && run.valid && !/the robot could not play/.test(run.output ?? run.text);
  t.log('flows', red, `${added.length} robot flow(s): ${added.join(', ')}${red ? '; they fail on the current app' : '; they do not newly fail on the current app, so they prove nothing about this change'}`);
  return red;
}

export async function testsFirst(t: TaskRun): Promise<StageResult> {
  const { o, dir, store, taskId } = t;
  const robot = existsSync(path.join(dir, PLAY_FILE));
  const needTests = t.risk !== 'low';
  const writes = o.mode === 'feature' && (needTests || (!!o.ui && robot));
  if (t.rules.length && !writes) throw new TaskError(`rules of the plan (${t.rules.map((r) => r.id).join(', ')}) need tests written first: use feature with medium or high risk, or --ui in a project with robot flows`);
  if (writes) {
    const planFile = path.join(dir, PLAN_FILE);
    const plan = existsSync(planFile) ? P.section('plan', readFileSync(planFile, 'utf8').slice(0, PLAN_MAX_CHARS)) : '';
    const prompt = assemblePrompt({
      stepTemplate: [P.ACCEPTANCE, robot ? FLOWS : '', needTests ? '' : P.FLOWS_ONLY, t.rules.length ? P.RULE_TAGS : ''].filter(Boolean).join('\n\n'),
      context: [
        P.section('request', o.request), P.section('test_runner', t.runner), P.section('existing_tests', t.trackedTests().slice(0, 30).join('\n')),
        robot ? plan : '',
        t.decisions,
        robot ? P.section('existing_flows', JSON.stringify(loadPlay(dir).flows)) : '',
        P.section('repo_map', t.map()),
      ].filter(Boolean).join('\n\n'),
    });
    let { r, w } = await t.schemaCall('acceptance_tests', () => t.packetCall(prompt, P.acceptanceSchema(robot)), 'acceptance', 'produce');
    t.testFamily = w.family;
    if (!r.ok) return 'basarisiz';
    let out = r.result.output as Written;
    if (needTests && (!out.visible.length || !out.hidden.length)) {
      // An empty answer is a slip of the model, not a question for the owner: asked once more.
      const more = await t.schemaCall('acceptance_tests', () => t.packetCall(`${prompt}\n\nYour previous answer left "${out.visible.length ? 'hidden' : 'visible'}" empty. Both "visible" and "hidden" need at least one test file.`, P.acceptanceSchema(robot)), 'acceptance-again', 'produce');
      if (more.r.ok) {
        ({ r, w } = more);
        t.testFamily = w.family;
        out = more.r.result.output as Written;
      }
    }
    if (needTests && (!out.visible.length || !out.hidden.length)) {
      t.ask('the acceptance writer did not return both visible and hidden tests');
      t.log('acceptance', false, `visible ${out.visible.length}, hidden ${out.hidden.length}: both are required at ${t.risk} risk`);
      return 'beklemede';
    }
    await argueOverTests(t, w, out, plan, robot, needTests);
    for (const f of out.visible) t.acceptance.push(writeConfined(dir, f.path, f.content));
    const hiddenFiles = Object.fromEntries(out.hidden.map((f) => [testRel(f.path), f.content]));
    const clash = Object.keys(hiddenFiles).filter((h) => t.acceptance.includes(h) || existsSync(path.join(dir, h)));
    if (clash.length) throw new TaskError(`hidden test paths clash with files in the tree: ${clash.join(', ')}`);
    saveHidden(o.repo, taskId, hiddenFiles);
    const flowsRed = robot && addNewFlows(t, out.flows ?? []);
    // Before any code is paid for: a rule nobody can check would only be "done" by word.
    const bare = rulesWithoutTest(t.rules, [...t.trackedTests(), ...t.acceptance].flatMap((f) => titlesIn(t.readTest(f))).concat(flowNames(dir)));
    if (bare.length) {
      t.log('rules', false, `no test carries ${bare.map((r) => r.id).join(', ')}`);
      t.ask(...bare.map((r) => `no test could be written for rule ${r.id} (${r.text}); make it testable in the plan, or mark it "${r.id} (untestable): ..."`));
      return 'beklemede';
    }
    if (t.rules.length) t.log('rules', true, `every rule of this task has a test: ${t.rules.map((r) => `${r.id}${r.untestable ? ' (cannot be tested)' : ''}`).join(', ')}`);
    if (!out.visible.length) {
      if (!flowsRed) {
        t.ask('the robot flows for this screen change do not fail on the current app, so they cannot show the change works; check them');
        return 'beklemede';
      }
    } else {
      // Red means the new tests themselves fail: a failure that was already there proves nothing.
      const red = await t.measure(t.testGate);
      const v = compareToBaseline(t.baseline, red);
      if (!red.valid || !v.newFailures.length) {
        t.ask('the acceptance tests do not newly fail on the current code, so they cannot show the change works; check them');
        t.log('acceptance', false, red.valid ? 'no new failing test before any change' : `run not usable: ${red.reason}`);
        return 'beklemede';
      }
      t.minExecuted = red.tests?.executed ?? 0;
      const green = noteRed(store, t.rules.filter((r) => !r.untestable).map((r) => r.id), v.newFailures);
      if (green.length) t.signals.push(`no new test for ${green.join(', ')} fails on the code from before this change: the test may check nothing, or the defect is already gone`);
      t.log('acceptance', true, `${t.acceptance.length} visible (newly failing: ${v.newFailures.length}), ${Object.keys(hiddenFiles).length} hidden stored outside the repo`);
    }
  }
  if (o.mode === 'debug') {
    const pack = buildPack({ cwd: dir, request: o.request, maxTokens: 12_000 });
    const prompt = assemblePrompt({ stepTemplate: P.REPRO, context: [pack.text, t.decisions, P.section('test_runner', t.runner), P.section('repo_map', t.map())].filter(Boolean).join('\n\n') });
    const { r, w } = await t.schemaCall('acceptance_tests', () => ({ prompt, cwd: dir, mode: 'read', maxToolCalls: 25, schema: P.REPRO_SCHEMA, timeoutMs: t.timeoutMs }), 'repro', 'produce');
    t.testFamily = w.family;
    if (!r.ok) return 'basarisiz';
    const out = r.result.output as { test: { path: string; content: string }; root_cause: string; evidence: string };
    if (out.root_cause.trim().length < 10) {
      t.log('repro', false, 'no root cause given; the fix step does not open without one');
      return 'beklemede';
    }
    const rel = writeConfined(dir, out.test.path, out.test.content);
    const red = await t.measure(t.testGate);
    const v = compareToBaseline(t.baseline, red);
    if (!red.valid || !v.newFailures.length) {
      t.ask('the reproduction test does not newly fail on the current code; the bug is not reproduced');
      t.log('repro', false, red.valid ? 'reproduction test does not fail' : `run not usable: ${red.reason}`);
      return 'beklemede';
    }
    t.acceptance.push(rel);
    t.minExecuted = red.tests?.executed ?? 0;
    t.reproNames = v.newFailures;
    t.rootCause = `${out.root_cause}\nEvidence: ${out.evidence}`;
    t.log('repro', true, `${rel} fails (${v.newFailures.join(', ')}); root cause recorded`);
  }
  t.testsCommit = t.commit('proofmill: acceptance tests');
  t.head = t.testsCommit;
  // Every test already in the tree is locked, not only the new ones: weakening an existing test
  // is as good as deleting it. The producer may add tests, never change these.
  t.lock = t.lockTests();
  t.hidden = loadHidden(o.repo, taskId);
  t.testSources = [...t.acceptance.map((f) => t.readTest(f)), ...Object.values(t.hidden)];
  return undefined;
}
