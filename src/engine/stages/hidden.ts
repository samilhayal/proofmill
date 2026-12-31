// Hidden acceptance tests, bound to the commit they ran on. They must add executed tests and
// pass; a failure gets one generalizing round, then their writer says once whether the test is wrong.
// Cases that never ran go straight back to their writer. Also the debug revert proof.

import { proveFix } from '../../review/prove.ts';
import { assemblePrompt } from '../../context/assemble.ts';
import { caseNames, declaredTests, hiddenLeaks, importsOf, runHidden, type HiddenRun } from '../../tests/hidden.ts';
import * as P from '../prompts.ts';
import { failureExcerpt } from '../../tools/output.ts';
import { applyEdits, type Edit } from '../../tests/edits.ts';
import { saveHidden, weakerThan } from '../../tests/hidden.ts';
import { scanForBypass } from '../../tests/lock.ts';
import { redactSecrets } from '../../security/redact.ts';
import type { Checked, StageResult, TaskRun } from '../task-run.ts';

/** Every hidden test must have run, not just some of them. */
const allRan = (h: HiddenRun, visibleExecuted: number, declared: number) => (h.executed ?? 0) >= visibleExecuted + Math.max(1, declared);
/** Hidden cases the runner's own report does not list; [] when it names no tests. */
const notRun = (h: HiddenRun, hidden: Record<string, string>) => {
  const ran = h.result?.tests?.ranNames;
  return ran ? Object.values(hidden).flatMap(caseNames).filter((n) => !ran.some((r) => r === n || r.endsWith(` › ${n}`))) : [];
};

interface Look { ok: boolean; /** Some cases never ran: the tests, not the code, need work. */ unrun?: boolean; problem?: string }

/** Runs the hidden tests on t.head; false when they fail, did not run, or may have leaked. */
export const verifyHidden = async (t: TaskRun, c: Checked): Promise<boolean> => (await look(t, c)).ok;

async function look(t: TaskRun, c: Checked): Promise<Look> {
  if (!Object.keys(t.hidden).length) return { ok: true };
  const leaks = hiddenLeaks(c.diff, t.hidden);
  if (leaks.length) {
    t.signals.push(`hidden test text appears in the change at ${leaks.join(', ')}: hidden tests may have leaked`);
    t.log('hidden', false, `leak suspected at ${leaks.join(', ')}; hidden result not counted`);
    return { ok: false };
  }
  const h = await runHidden(t.o.repo, { taskId: t.taskId, commit: t.head, gate: t.testGate, record: t.store });
  if (h.result?.fault) await t.measure(t.testGate); // stops here when it is this computer
  const visible = c.test?.tests?.executed ?? 0;
  const declared = declaredTests(t.hidden);
  const missing = notRun(h, t.hidden);
  const ok = h.ran && !!h.result?.ok && !!h.result.valid && allRan(h, visible, declared) && !missing.length;
  if (!ok) t.log('hidden', false, h.reason ?? (h.result?.ok && missing.length ? `${missing.length} hidden test(s) never ran` : h.result?.ok && !allRan(h, visible, declared) ? `only ${Math.max(0, (h.executed ?? 0) - visible)} of ${Math.max(1, declared)} hidden test(s) were run by the test command` : `${h.result?.tests?.failed ?? 0} hidden check(s) failed`));
  if (ok) return { ok };
  const unrun = h.ran && !!h.result?.ok;
  return { ok, unrun, problem: unrun ? `The run passed, but not every case was run. Never ran: ${missing.join('; ') || 'at least one case'}` : failureExcerpt(h.result?.text ?? h.reason ?? '') };
}

/**
 * The writer of the hidden tests looks at them once more. What it changes must keep every case and
 * check and must still fail on the code from before the work; nothing about it reaches the producer.
 */
async function mendHidden(t: TaskRun, problem: string): Promise<boolean> {
  const show = Object.entries(t.hidden).map(([f, s]) => `## ${f}\n${s}`).join('\n\n');
  const used = [...new Set(Object.entries(t.hidden).flatMap(([f, s]) => importsOf(f, s)))]
    .map((f) => ({ f, r: t.git(t.dir, ['show', `${t.testsCommit}:${f}`], [0, 128]) }))
    .filter((x) => x.r.status === 0).map((x) => `## ${x.f}\n${x.r.out}`).join('\n\n');
  const prompt = assemblePrompt({ stepTemplate: P.HIDDEN_DISPUTE, context: [P.section('request', t.o.request), P.section('test_runner', t.runner), P.section('problem', problem.slice(0, 6_000)), P.section('tests', show), P.section('project_files', redactSecrets(used).text.slice(0, 24_000)), P.section('repo_map', t.map())].join('\n\n') });
  const { r } = await t.schemaCall('acceptance_tests', () => t.packetCall(prompt, P.DISPUTE_SCHEMA), 'hidden-dispute', 'produce');
  const no = (why: string) => { t.log('hidden-dispute', false, why); return false; };
  if (!r.ok) return no('the hidden tests could not be judged');
  const out = r.result.output as { upheld: boolean; files: { path: string; content: string }[]; edits?: Edit[] | null };
  if (!out.upheld) return no('their writer stands by the hidden tests: the code is wrong');
  const rel = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
  const next = { ...t.hidden };
  for (const f of Object.keys(next)) {
    const fit = applyEdits(next[f], (out.edits ?? []).filter((e) => rel(e.path) === f));
    if (fit.missed.length) return no('the correction of a hidden test does not fit its text');
    next[f] = out.files.find((x) => rel(x.path) === f)?.content ?? fit.text;
    if (weakerThan(t.hidden[f], next[f])) return no('the corrected hidden test checks less than before');
    const old = new Set(t.hidden[f].split('\n').map((l) => l.trim()));
    if (scanForBypass(`+++ b/${f}\n@@ -0,0 +1 @@\n${next[f].split('\n').map((l) => `+${l}`).join('\n')}`).some((x) => !old.has(x.text))) return no('the corrected hidden test skips or silences a check');
  }
  if (Object.keys(next).every((f) => next[f] === t.hidden[f])) return no('no hidden test was changed');
  saveHidden(t.o.repo, t.taskId, next);
  const before = await runHidden(t.o.repo, { taskId: t.taskId, commit: t.testsCommit, gate: t.testGate });
  const red = !!before.result && hiddenRed(t, before);
  if (!red) {
    saveHidden(t.o.repo, t.taskId, t.hidden);
    return no('the corrected hidden tests pass without the change, so they would prove nothing');
  }
  t.hidden = next;
  t.testSources = [...t.acceptance.map((f) => t.readTest(f)), ...Object.values(next)];
  t.save('produced'); // the record names the hidden tests by their content
  t.log('hidden-dispute', true, 'a hidden test was wrong or could not run; its writer corrected it');
  return true;
}

/** Whether a hidden case itself is red: the visible tests are red there too and must not stand in for it. */
function hiddenRed(t: TaskRun, h: HiddenRun): boolean {
  const seen = t.acceptance.flatMap((f) => [f, ...caseNames(t.readTest(f))]);
  const old = t.baseline.failedNames ?? [];
  return (h.result?.tests?.failedNames ?? []).map((n) => n.replace(/\\/g, '/')).some((n) => !old.includes(n) && !seen.some((x) => n === x || n.endsWith(x)));
}

export async function hiddenStage(t: TaskRun, produced: Checked): Promise<{ stop: StageResult } | { produced: Checked }> {
  let seen = await look(t, produced);
  let hiddenOk = seen.ok;
  const hasHidden = Object.keys(t.hidden).length > 0;
  const leaked = () => t.signals.some((s) => s.includes('leaked'));
  let mended = false;
  const mend = async (): Promise<void> => {
    if (mended || hiddenOk || !seen.problem || leaked()) return;
    mended = true;
    if (!(await mendHidden(t, seen.problem))) return;
    seen = await look(t, produced);
    hiddenOk = seen.ok;
  };
  // Nothing in the code can make a case run that the runner does not pick up.
  if (seen.unrun && !t.overCap('hidden-dispute')) await mend();
  if (!hiddenOk && hasHidden && !leaked()) {
    if (t.overCap('produce-hidden')) return { stop: 'beklemede' };
    const prompt = assemblePrompt({
      stepTemplate: P.FIX,
      context: [P.section('request', t.o.request), P.section('failures', 'Independent acceptance checks you cannot see failed. The visible tests pass, so the code most likely handles only the visible cases. Implement the general behaviour the request describes.')].join('\n\n'),
    });
    const r = await t.produceCall('produce-hidden', prompt, prompt);
    if (r.ok) {
      const c = await t.check(t.testsCommit);
      if (c.tampered.length) return { stop: t.onTamper('produce-hidden', c) };
      t.ask(...c.asks);
      if (c.ok) {
        produced = c;
        t.head = t.commit('proofmill: generalize after hidden checks');
        seen = await look(t, c);
        hiddenOk = seen.ok;
      }
    }
    if (!t.overCap('hidden-dispute')) await mend();
  }
  if (hasHidden) t.log('hidden', hiddenOk, hiddenOk ? 'hidden acceptance tests ran and pass' : 'hidden acceptance tests not passed');
  if (!hiddenOk) return { stop: 'dogrulanmadi' };

  if (t.o.mode === 'debug') {
    const proof = await proveFix(t.o.repo, { fixCommit: t.head, gate: t.testGate, expectFailing: t.reproNames, record: { store: t.store, taskId: t.taskId } });
    t.log('revert-proof', proof.ok, proof.reason);
    if (!proof.ok) return { stop: 'dogrulanmadi' };
  }
  return { produced };
}
