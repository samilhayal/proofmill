// Producer-blind review of the whole change from the original base. A serious finding brings its own
// test and counts only once that test fails here; proven ones get one fix round, verified on the fix state.
// From medium risk on two models review apart, then each tries once to refute what the other could not
// prove. They never vote: only a failing test changes the code, and only a passing one closes a finding.
// A small, low-risk change (size S, measured by git) skips the review; checks still ran.

import { rmSync } from 'node:fs';
import path from 'node:path';
import { buildPack } from '../../context/pack.ts';
import { baselineOf, compareToBaseline, type Baseline } from '../../gates/baseline.ts';
import { runGate, stateId } from '../../gates/gates.ts';
import { assemblePrompt } from '../../context/assemble.ts';
import { addFinding, gatekeeping, transition } from '../../review/findings.ts';
import { scanEmbeddedValues, TEST_FILE } from '../../review/scans.ts';
import { writeConfined } from '../../worktree/confined.ts';
import * as P from '../prompts.ts';
import { PROVEN_FINDINGS_SCHEMA, REVIEW_TEMPLATE, type Finding } from '../review.ts';
import { secondEye, type Worker } from '../dispatch.ts';
import { TAKEOVER, type Checked, type StageResult, type TaskRun } from '../task-run.ts';
import { riskOfChange, TaskError } from '../task-types.ts';
import { verifyHidden } from './hidden.ts';

/**
 * Lens of the second reviewer on high-risk work. Two reviewers with different lenses catch more
 * than two with the same question; neither sees the other's findings before both are written.
 */
const SECURITY_LENS = `Lens for this review: security and data safety. Look first for authentication or authorization
gaps, data loss or corruption, injection, secrets or personal data exposed (logs, errors, storage),
unsafe migrations, and race conditions on money, quotas or records. Report other real defects too.`;

/** Bounds of a "small" change (axis S: at most 2 target files, a few steps). */
const S_MAX_FILES = 2;
const S_MAX_LINES = 80;

/** Size measured by git itself (numstat) on the committed base..head diff, risk from the same files. */
function isSmall(t: TaskRun): boolean {
  const numstat = t.git(t.dir, ['diff', '--numstat', '-z', '--no-renames', t.wt.base, t.head]).out.split('\0').filter(Boolean);
  let changedLines = 0;
  let unmeasured = false;
  const committedFiles: string[] = [];
  for (const rec of numstat) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(rec);
    if (!m) {
      unmeasured = true;
      continue;
    }
    committedFiles.push(m[3]);
    if (m[1] === '-' || m[2] === '-') unmeasured = true; // binary: no line count
    else changedLines += Number(m[1]) + Number(m[2]);
  }
  const sourceFiles = committedFiles.filter((f) => !TEST_FILE.test(f));
  const committedRisk = riskOfChange(committedFiles);
  const small = t.risk === 'low' && committedRisk === 'low' && t.o.mode !== 'debug' && !unmeasured && sourceFiles.length <= S_MAX_FILES && changedLines <= S_MAX_LINES && !t.signals.length;
  if (small) t.log('review', true, `skipped: small low-risk change (${sourceFiles.length} file(s), ${changedLines} line(s)); checks and final verification still run`);
  else t.log('size', false, `not treated as small (${sourceFiles.length} source file(s), ${changedLines} changed line(s)${unmeasured ? ', unmeasured file' : ''}, risk ${t.risk}/${committedRisk}${t.signals.length ? ', scan signals' : ''}); full review`);
  return small;
}

/** Without `produced` the task goes on after its findings were proven: only their fix is left. */
export async function reviewStage(t: TaskRun, produced?: Checked): Promise<StageResult> {
  for (const h of produced ? scanEmbeddedValues(produced.diff, t.testSources) : []) t.signals.push(`${h.file}:${h.line} ${h.rule}: ${h.text}`);
  if (!produced) {
    const stop = await fixProven(t);
    if (stop) return stop;
  } else if (!(t.o.size === 'S' && isSmall(t))) {
    const stop = await blindReview(t);
    if (stop) return stop;
  }
  const gk = gatekeeping(t.store, t.taskId);
  for (const f of gk.unproven) {
    const name = `unproven ${f.severity} finding #${f.id} (${f.file ?? '?'}:${f.line ?? '?'}): ${f.claim}`;
    const no = t.refuted.get(f.id);
    // A test that ran and a second model both speak against it: noted, not a question for the owner.
    if (no && t.proofPassed.has(f.id)) t.log('settled', true, `${name} is dropped: its own test passes and the other reviewer refutes it: ${no}`);
    else t.ask(`${name}${t.proofPassed.has(f.id) ? ' (the test written to show it passes)' : ''}${no ? ` (the other reviewer disagrees: ${no})` : ''}`);
  }
  if (gk.blocking.length) return t.report.asks.length ? 'beklemede' : 'dogrulanmadi';
  return undefined;
}

async function blindReview(t: TaskRun): Promise<StageResult> {
  const { dir, store, taskId, producer } = t;
  const pack = buildPack({ cwd: dir, request: t.o.request, diffBase: t.wt.base, blindProducer: true, signals: t.signals, maxTokens: 60_000 });
  if (!pack.sections.some((s) => s.name === 'diff' && s.text.trim())) throw new TaskError('review pack has no diff; refusing to review nothing');
  if (pack.incomplete.length) {
    t.log('review', false, `review pack incomplete: ${pack.incomplete.join('; ')}`);
    t.ask(`the change is too large or partly unreadable for one review (${pack.incomplete.join('; ')}); split it or review it in parts`);
    return 'beklemede';
  }
  const context = [pack.text, t.decisions, P.section('test_runner', t.runner), P.section('repo_map', t.map())].filter(Boolean).join('\n\n');
  const reviewPrompt = assemblePrompt({ stepTemplate: `${REVIEW_TEMPLATE}\n\n${P.WITH_PROOF}`, context });
  const { r: rv, w: reviewer } = await t.schemaCall(`review_of_${producer.family}`, () => t.packetCall(reviewPrompt, PROVEN_FINDINGS_SCHEMA), 'review', 'verify');
  if (!rv.ok) return 'dogrulanmadi';
  const first = (rv.result.output as { findings: Finding[] }).findings;
  const serious = (fs: Finding[]) => fs.filter((f) => f.severity === 'critical' || f.severity === 'high').length;
  t.log('review', true, `${first.length} finding(s), ${serious(first)} serious (${reviewer.agentId})`);
  const found: Finding[] = [...first];
  const byWho: Worker[] = first.map(() => reviewer);
  /** Findings both reviewers reported on their own. */
  const agreed = new Set<number>();
  let other: Worker | undefined;

  // ── High risk: a second, independent review is required and looks at security. Below it the second model is
  // asked only about what the first could not prove ──
  const high = t.risk === 'high';
  if (high) {
    const [role, step] = ['review_security', 'review-security'];
    const second = secondEye(t.dispatcher, producer.family, reviewer, role);
    if (!second || !t.mayCheck(second)) t.log(step, false, 'no second reviewer: no other model here');
    else {
      const secPrompt = assemblePrompt({ stepTemplate: `${REVIEW_TEMPLATE}\n\n${P.WITH_PROOF}\n\n${SECURITY_LENS}`, context });
      const build = () => t.packetCall(secPrompt, PROVEN_FINDINGS_SCHEMA);
      const { r: sv, w: sw } = await t.schemaCall(role, build, step, 'verify', second);
      if (sv.ok) {
        other = sw;
        const more = (sv.result.output as { findings: Finding[] }).findings;
        // Only a repeat of the same claim at the same place is dropped. Two claims at one line may be
        // two problems, or the same one rated higher: both go on to proof, so no severity is lost.
        const key = (f: Finding) => `${f.file}:${f.line}:${f.claim.trim().toLowerCase().replace(/\s+/g, ' ')}`;
        // A repeat rated higher replaces the kept one, with its reviewer.
        const rank = (f: Finding) => ['preference', 'low', 'medium', 'high', 'critical'].indexOf(f.severity);
        const at = new Map(found.map((f, i) => [key(f), i]));
        const fresh: Finding[] = [];
        for (const f of more) {
          const i = at.get(key(f));
          if (i === undefined) {
            at.set(key(f), found.length);
            fresh.push(f);
            found.push(f);
            byWho.push(sw);
            continue;
          }
          if (i < first.length) agreed.add(i);
          // Whoever wrote the proof test, it goes with the finding that stays.
          const test = [f, found[i]].map((x) => x.test).find((x) => x?.path.trim() && x.content.trim());
          if (rank(f) > rank(found[i])) {
            if (serious([f]) && !serious([found[i]])) fresh.push(f);
            found[i] = f;
            byWho[i] = sw;
          }
          if (test && !found[i].test?.content.trim()) found[i] = { ...found[i], test };
        }
        t.log(step, true, `${more.length} finding(s), ${fresh.length} new, ${serious(fresh)} new serious (${sw.agentId})`);
      }
    }
  }
  const ids = found.map((f, i) => addFinding(store, { taskId, severity: f.severity, file: f.file, line: f.line, claim: f.claim, evidence: f.evidence, fix: f.fix, reviewer: byWho[i].agentId, family: byWho[i].family }));
  if (t.risk === 'high' && !t.report.steps.some((x) => x.step === 'review-security' && x.ok)) {
    // A required review is missing: the owner decides before any proof or fix can settle the status.
    t.ask('this high-risk change got only one review (the security reviewer was not available); accept it, or rerun when it is?');
    return 'beklemede';
  }

  // ── Prove serious findings, fix the proven ones, verify on the fix state ──
  const toProve = ids.map((id, i) => ({ id, f: found[i] })).filter((x) => x.f.severity === 'critical' || x.f.severity === 'high');
  if (!toProve.length) return undefined;
  const proven: { id: number; test: string; names: string[] }[] = [];
  // Each proof is judged against the tree with the earlier proof tests in it, so only this
  // test's own failures count (an earlier red proof test must not prove the next finding).
  let current: Baseline | undefined;
  const prove = (id: number, test: Finding['test']): void => {
    if (!test?.path.trim() || !test.content.trim()) return;
    current ??= baselineOf(runGate(dir, t.testGate));
    let rel: string;
    try {
      rel = writeConfined(dir, test.path, test.content);
    } catch (e) {
      return t.log('prove', false, `proof test rejected: ${(e as Error).message}`);
    }
    const r = runGate(dir, t.testGate, { store, taskId });
    const v = compareToBaseline(current, r);
    if (r.valid && v.newFailures.length && r.evidenceId) {
      transition(store, id, 'kanitlandi', { evidenceId: r.evidenceId, note: `failing test ${rel}` });
      proven.push({ id, test: rel, names: v.newFailures });
      current = baselineOf(r);
    } else {
      rmSync(path.join(dir, rel), { force: true });
      // A passing test may simply have missed the point, so the finding stays open. It must have run:
      // a file the runner does not pick up adds no test to the count.
      const ran = (r.tests?.total ?? 0) > (current.total ?? 0);
      if (ran && r.valid && !v.blocking && !v.newFailures.length) t.proofPassed.add(id);
    }
  };
  for (const x of toProve) prove(x.id, x.f.test);
  t.log('prove', true, `${proven.length}/${toProve.length} serious finding(s) reproduced by a failing test`);

  // ── What one reviewer could not prove, the other tries once to refute, or to prove better ──
  const open = toProve.filter((x) => !proven.some((p) => p.id === x.id) && !agreed.has(ids.indexOf(x.id)));
  if (!high && open.length && t.mayArgue('rebut')) {
    const second = secondEye(t.dispatcher, producer.family, reviewer);
    if (second && t.mayCheck(second)) other = second;
  }
  for (const judge of other ? [reviewer, other] : []) {
    const theirs = open.filter((x) => byWho[ids.indexOf(x.id)] !== judge);
    if (!theirs.length || !t.mayArgue('rebut')) continue;
    const listed = theirs.map((x) => `- id ${x.id} [${x.f.severity}] ${x.f.file}:${x.f.line} ${x.f.claim}\n  evidence: ${x.f.evidence}\n  proof: ${t.proofPassed.has(x.id) ? 'its test ran and passed' : 'no usable test'}`).join('\n');
    const prompt = assemblePrompt({ stepTemplate: P.REBUT, context: [context, P.section('findings', listed)].join('\n\n') });
    const { r } = await t.schemaCall('second_eye', () => t.packetCall(prompt, P.REBUT_SCHEMA), 'rebut', 'verify', judge, true);
    if (!r.ok) continue;
    const { verdicts } = r.result.output as { verdicts: { id: number; stands: boolean; reason: string; test: { path: string; content: string } }[] };
    const seen = new Map(verdicts.map((v) => [v.id, v]));
    const before = proven.length;
    let refuted = 0;
    for (const x of theirs) {
      const v = seen.get(x.id);
      if (!v) continue;
      if (v.stands) prove(x.id, v.test);
      else {
        t.refuted.set(x.id, v.reason.split('\n')[0].slice(0, 300));
        refuted++;
      }
    }
    t.log('rebut', true, `${judge.agentId} on ${theirs.length} unproven finding(s) of the other reviewer: ${refuted} refuted, ${proven.length - before} now proven by a test`);
  }
  if (!proven.length || t.overCap('finding-fix')) return undefined;

  t.head = t.commit('proofmill: proof tests');
  t.lock = t.lockTests();
  t.proven = proven.map((p) => {
    const f = found[ids.indexOf(p.id)];
    return { ...p, claim: `- ${f.file}:${f.line} ${f.claim} (test: ${p.test})` };
  });
  t.save('proven');
  return fixProven(t);
}

/** One round of the producer on the proven findings, verified on the fix state. */
async function fixProven(t: TaskRun): Promise<StageResult> {
  const { dir, store, taskId, proven } = t;
  // Unfinished work of a run that was cut off here.
  const begun = !!t.git(dir, ['status', '--porcelain', '--untracked-files=all']).out.trim();
  const list2 = proven.map((p) => p.claim).join('\n');
  const proofTests = proven.map((p) => `## ${p.test}\n${t.readTest(p.test)}`).join('\n\n');
  const fixPrompt = assemblePrompt({ stepTemplate: P.FINDING_FIX, context: [P.section('findings', list2), P.section('proof_tests', proofTests), t.decisions, P.section('repo_map', t.map())].filter(Boolean).join('\n\n') }) + (begun ? `\n\n${TAKEOVER}` : '');
  const fx = await t.produceCall('finding-fix', fixPrompt, fixPrompt);
  if (!fx.ok) return undefined;
  const c = await t.check(t.head, proven.flatMap((p) => p.names));
  if (c.tampered.length) return t.onTamper('finding-fix', c);
  t.ask(...c.asks);
  if (!c.ok) {
    t.log('finding-fix', false, `${c.failures.length} check(s) failed after the fix`);
    return undefined;
  }
  t.head = t.commit('proofmill: fix proven findings');
  // Hidden tests and the full gate set must hold again on the new commit.
  if (!(await verifyHidden(t, c))) return 'dogrulanmadi';
  const fixState = stateId(dir);
  const green = runGate(dir, t.testGate, { store, taskId });
  for (const p of proven) {
    transition(store, p.id, 'duzeltildi', { stateId: fixState });
    if (green.ok && green.valid && green.evidenceId) transition(store, p.id, 'dogrulandi', { evidenceId: green.evidenceId });
  }
  t.log('finding-fix', green.ok, green.ok ? 'proven findings fixed and verified on the fix state' : 'tests not green after the fix');
  return undefined;
}
