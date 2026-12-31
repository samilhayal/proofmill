// Production rounds: the producer writes, every check runs, a failed round gets only the failure
// excerpt, in the same session when the CLI can continue one. A round that writes nothing, or the
// same failure twice in a row, stops the task instead of burning more rounds. A producer that
// says a locked test is wrong is heard once, by the test writer's family.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compareToBaseline } from '../../gates/baseline.ts';
import { runGate } from '../../gates/gates.ts';
import { PLAY_FILE } from '../../play/play.ts';
import { assemblePrompt } from '../../context/assemble.ts';
import { redactSecrets } from '../../security/redact.ts';
import { loadRegistry, selectSkills, SKILL_CACHE, type SelectedSkill } from '../../skills/registry.ts';
import { weakerThan } from '../../tests/hidden.ts';
import { createLock, scanForBypass } from '../../tests/lock.ts';
import { linkNodeModules, withReadWorktree } from '../../worktree/worktree.ts';
import { lessons, noteFailures } from '../lessons.ts';
import { applyEdits, type Edit } from '../../tests/edits.ts';
import { needsSection } from '../needs.ts';
import * as P from '../prompts.ts';
import { TAKEOVER, type Checked, type StageResult, type TaskRun } from '../task-run.ts';
import { askThePlan } from './replan.ts';

/** Design rules a project keeps for its screens (written in the plan step from research). */
export const DESIGN_FILE = 'docs/proofmill/tasarim.md';
const DESIGN_MAX_CHARS = 8_000;

const said = (text: string) => redactSecrets(text).text.replace(/\s+/g, ' ').trim().slice(0, 400);

function methodNotes(t: TaskRun): SelectedSkill[] {
  const reg = loadRegistry();
  const pick = (step: string, maxSkills: number, maxTokens: number) => selectSkills(reg, SKILL_CACHE, step, { family: t.producer.family, maxSkills, maxTokens });
  if (t.o.mode === 'debug') return pick('bugfix', 1, 1_000);
  return t.o.ui ? [...pick('frontend', 1, 2_500), ...pick('implement', 1, 600)] : pick('implement', 1, 1_000);
}

function designRules(t: TaskRun): string {
  const file = path.join(t.dir, DESIGN_FILE);
  return t.o.ui ? P.section('design_rules', [P.SCREEN_RULES, existsSync(file) ? readFileSync(file, 'utf8').slice(0, DESIGN_MAX_CHARS) : ''].filter(Boolean).join('\n\n')) : '';
}

/** The robot user's flows: the texts on the screen must match them, and they are locked. */
function flowRules(t: TaskRun): string {
  const file = path.join(t.dir, PLAY_FILE);
  return existsSync(file) ? P.section('robot_flows', readFileSync(file, 'utf8').slice(0, DESIGN_MAX_CHARS)) : '';
}

/** Lines "TEST_WRONG: file:line - reason" that name an acceptance test of this task. */
export function disputes(text: string, acceptance: string[]): string[] {
  return [...text.matchAll(/^\W*TEST_WRONG:\s*(.+)$/gm)].map((m) => m[1].trim().slice(0, 500)).filter((d) => acceptance.some((f) => d.replace(/\\/g, '/').includes(f)));
}

/**
 * Puts the producer's claims to the test writer's family. A corrected test replaces the old one
 * only if it keeps every case, bypasses nothing and still fails on the code before the change.
 */
async function settleDispute(t: TaskRun, claims: string[]): Promise<{ upheld: boolean; reason: string }> {
  const tests = t.acceptance.map((f) => `## ${f}\n${t.readTest(f)}`).join('\n\n');
  const prompt = assemblePrompt({ stepTemplate: P.DISPUTE, context: [P.section('request', t.o.request), P.section('claims', claims.join('\n')), P.section('tests', tests), P.section('repo_map', t.map())].join('\n\n') });
  const { r } = await t.schemaCall('acceptance_tests', () => t.packetCall(prompt, P.DISPUTE_SCHEMA), 'test-dispute', 'produce');
  if (!r.ok) return { upheld: false, reason: 'the claim could not be judged' };
  const out = r.result.output as { upheld: boolean; reason: string; files: { path: string; content: string }[]; edits?: Edit[] | null };
  const rel = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
  const edited = [...new Set((out.edits ?? []).map((e) => rel(e.path)))].filter((p) => t.acceptance.includes(p) && claims.some((c) => c.replace(/\\/g, '/').includes(p))).map((p) => ({ path: p, ...applyEdits(t.readTest(p), out.edits!.filter((e) => rel(e.path) === p)) }));
  const misfit = edited.find((e) => e.missed.length);
  if (out.upheld && misfit) return { upheld: false, reason: `the correction does not fit ${misfit.path}: ${misfit.missed[0]}` };
  const files = [...edited.map((e) => ({ path: e.path, content: e.text })), ...out.files.map((f) => ({ path: rel(f.path), content: f.content })).filter((f) => !edited.some((e) => e.path === f.path))].filter((f) => t.acceptance.includes(f.path) && f.content !== t.readTest(f.path)
    && claims.some((c) => c.replace(/\\/g, '/').includes(f.path))); // a test nobody disputed stays as it is
  if (!out.upheld || !files.length) return { upheld: false, reason: said(out.reason) };

  for (const f of files) {
    const weaker = weakerThan(t.readTest(f.path), f.content);
    if (weaker) return { upheld: false, reason: `the corrected ${f.path} ${weaker}` };
    const added = `+++ b/${f.path}\n@@ -0,0 +1 @@\n${f.content.split('\n').map((l) => `+${l}`).join('\n')}`;
    const before = new Set(t.readTest(f.path).split('\n').map((l) => l.trim()));
    if (scanForBypass(added).some((h) => !before.has(h.text))) return { upheld: false, reason: `the corrected ${f.path} skips or silences a check` };
  }
  const proof = await withReadWorktree(t.o.repo, t.testsCommit, async (wt) => {
    linkNodeModules(wt);
    const red = () => {
      const run = runGate(wt.dir, t.testGate);
      return run.valid ? compareToBaseline(t.baseline, run).newFailures : [];
    };
    const before = red();
    for (const f of files) writeFileSync(path.join(wt.dir, f.path), f.content);
    const after = red();
    return { some: after.length > 0, silent: before.filter((n) => !after.includes(n)) };
  });
  // Every case that needed the change before must still need it, not just any one of them.
  if (proof.some && proof.silent.length) return { upheld: false, reason: `the corrected test no longer needs the change: ${proof.silent.slice(0, 3).join(', ')}` };
  if (!proof.some) return { upheld: false, reason: 'the corrected tests pass without the change, so they would prove nothing' };

  for (const f of files) writeFileSync(path.join(t.dir, f.path), f.content);
  // Only the tests are committed here; the producer's work stays uncommitted on top of them.
  t.git(t.dir, ['commit', '-q', '-m', 'proofmill: correct disputed acceptance tests', '--', ...files.map((f) => f.path)]);
  t.testsCommit = t.git(t.dir, ['rev-parse', 'HEAD']).out.trim();
  t.lock = createLock(t.dir, Object.keys(t.lock.files).filter((f) => existsSync(path.join(t.dir, f))));
  t.testSources = [...t.acceptance.map((f) => t.readTest(f)), ...Object.values(t.hidden)];
  return { upheld: true, reason: said(out.reason) };
}

export async function produce(t: TaskRun): Promise<{ stop: StageResult } | { produced: Checked }> {
  const { o } = t;
  let maxRounds = 1 + (t.risk === 'high' ? 3 : 2);
  const skills = methodNotes(t);
  const before = lessons(t.store);
  const design = [
    designRules(t), needsSection(t.dir), flowRules(t), t.decisions,
    o.earlier ? P.section('earlier_decisions', o.earlier) : '',
    o.alongside ? P.section('parallel_work', o.alongside) : '',
    before.length ? P.section('seen_before', before.join('\n')) : '',
  ].filter(Boolean).join('\n\n');
  let feedback = '';
  let lastFailure = '';
  let lastDiff = '';
  let disputed = false;
  let askedPlan = false;
  // A continued task may already hold unfinished work.
  const begun = !!t.git(t.dir, ['status', '--porcelain', '--untracked-files=all']).out.trim();
  for (let round = 0; round < maxRounds; round++) {
    const step = `produce-${round}`;
    if (t.overCap(step)) return { stop: 'beklemede' };
    const context = [
      P.section('request', o.request),
      t.rootCause ? P.section('root_cause', t.rootCause) : '',
      t.acceptance.length ? P.section('acceptance_tests', t.acceptance.map((f) => `## ${f}\n${t.readTest(f)}`).join('\n\n')) : '',
      design,
      feedback ? P.section('failures', feedback) : '',
      P.section('repo_map', t.map()),
    ].filter(Boolean).join('\n\n');
    const full = `${assemblePrompt({ stepTemplate: round === 0 ? P.PRODUCE : P.FIX, skills, context })}${round === 0 && begun ? `\n\n${TAKEOVER}` : ''}`;
    const next = round > 0 ? `${P.FIX}\n\n${P.section('failures', feedback)}\n` : undefined;
    const r = await t.produceCall(step, full, next);
    if (!r.ok) break;

    t.git(t.dir, ['add', '-A']);
    const diff = t.git(t.dir, ['diff', '--cached', t.testsCommit]).out;
    const claims = disputed ? [] : disputes(r.result.text, t.acceptance);
    if (!diff.trim() && !claims.length) {
      // Not a failed attempt but a worker that did nothing: another round would do the same.
      t.log(step, false, `the worker changed no file; it said: ${said(r.result.text) || '(nothing)'}`);
      return { stop: 'basarisiz' };
    }

    let c = await t.check(t.testsCommit);
    if (c.tampered.length) return { stop: t.onTamper(step, c) };
    let verdict = '';
    if (!c.ok && claims.length) {
      disputed = true;
      const d = await settleDispute(t, claims);
      t.log('test-dispute', d.upheld, `${d.upheld ? 'the test was wrong and is corrected' : 'the test stands'}: ${d.reason}`);
      if (d.upheld) {
        c = await t.check(t.testsCommit);
        if (c.tampered.length) return { stop: t.onTamper(step, c) };
        lastFailure = '';
      } else verdict = `\n\nYour claim that a test is wrong was judged and rejected: ${d.reason}`;
    }
    t.ask(...c.asks);
    t.log(step, c.ok, c.ok ? 'every check passes against the baseline' : `${c.failures.length} check(s) failed: ${c.failures[0].split('\n')[0]}; the worker said: ${said(r.result.text) || '(nothing)'}`);
    if (c.ok) {
      if (round === 0) t.dispatcher.tried?.(t.producer, true);
      t.head = t.commit('proofmill: produce');
      return { produced: c };
    }
    if (round === 0) t.dispatcher.tried?.(t.producer, false);
    noteFailures(t.store, t.taskId, t.testsCommit, c.failures);
    // The same failure twice in a row means another round will not help: either the test or
    // the request is wrong, or the producer cannot do it. Only the owner can tell which.
    // Whole failure text (gate summary and diagnostics), without timings, so a fixed first error
    // followed by a different one is not mistaken for a repeat.
    const signature = c.failures.map((f) => f.replace(/\d+(\.\d+)?\s*m?s\b|duration_ms[^\n]*/g, '').trim()).sort().join('\n|\n');
    const repeated = signature === lastFailure || (diff === lastDiff && !verdict);
    // Little thinking was not enough: more at once. Anything else goes one step up only for its last round.
    if (t.producer.effort === 'low' || round + 2 >= maxRounds) t.stepUp(step);
    // Out of rounds with a new failure each time: the plan may be the reason then too.
    if (repeated || round + 1 === maxRounds) {
      const answer = askedPlan ? undefined : await askThePlan(t, c.failures);
      askedPlan = true;
      if (answer === 'plan') return { stop: 'beklemede' };
      if (answer) {
        feedback = c.failures.join('\n\n') + answer.hint;
        lastFailure = '';
        lastDiff = '';
        maxRounds = Math.max(maxRounds, round + 2);
        continue;
      }
    }
    if (repeated) {
      t.log(step, false, 'the same check failed twice in a row; stopping instead of another round');
      t.ask(`the same failure repeated after a fix round: ${c.failures[0].split('\n')[0]}; is the test wrong or the request unclear?`);
      return { stop: 'beklemede' };
    }
    lastFailure = signature;
    lastDiff = diff;
    feedback = c.failures.join('\n\n') + verdict;
  }
  return { stop: 'dogrulanmadi' };
}
