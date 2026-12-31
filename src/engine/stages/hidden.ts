// Hidden acceptance tests, bound to the commit they ran on. They must add executed tests and
// pass; a failure gets one generalizing round. Also the debug revert proof.

import { proveFix } from '../../review/prove.ts';
import { assemblePrompt } from '../../context/assemble.ts';
import { caseNames, declaredTests, hiddenLeaks, runHidden, type HiddenRun } from '../../tests/hidden.ts';
import * as P from '../prompts.ts';
import type { Checked, StageResult, TaskRun } from '../task-run.ts';

/** Every hidden test must have run, not just some of them. */
const allRan = (h: HiddenRun, visibleExecuted: number, declared: number) => (h.executed ?? 0) >= visibleExecuted + Math.max(1, declared);
/** Hidden cases the runner's own report does not list; [] when it names no tests. */
const notRun = (h: HiddenRun, hidden: Record<string, string>) => {
  const ran = h.result?.tests?.ranNames;
  return ran ? Object.values(hidden).flatMap(caseNames).filter((n) => !ran.some((r) => r === n || r.endsWith(` › ${n}`))) : [];
};

/** Runs the hidden tests on t.head; false when they fail, did not run, or may have leaked. */
export async function verifyHidden(t: TaskRun, c: Checked): Promise<boolean> {
  if (!Object.keys(t.hidden).length) return true;
  const leaks = hiddenLeaks(c.diff, t.hidden);
  if (leaks.length) {
    t.signals.push(`hidden test text appears in the change at ${leaks.join(', ')}: hidden tests may have leaked`);
    t.log('hidden', false, `leak suspected at ${leaks.join(', ')}; hidden result not counted`);
    return false;
  }
  const h = await runHidden(t.o.repo, { taskId: t.taskId, commit: t.head, gate: t.testGate, record: t.store });
  if (h.result?.fault) await t.measure(t.testGate); // stops here when it is this computer
  const visible = c.test?.tests?.executed ?? 0;
  const declared = declaredTests(t.hidden);
  const missing = notRun(h, t.hidden);
  const ok = h.ran && !!h.result?.ok && !!h.result.valid && allRan(h, visible, declared) && !missing.length;
  if (!ok) t.log('hidden', false, h.reason ?? (h.result?.ok && missing.length ? `${missing.length} hidden test(s) never ran` : h.result?.ok && !allRan(h, visible, declared) ? `only ${Math.max(0, (h.executed ?? 0) - visible)} of ${Math.max(1, declared)} hidden test(s) were run by the test command` : `${h.result?.tests?.failed ?? 0} hidden check(s) failed`));
  return ok;
}

export async function hiddenStage(t: TaskRun, produced: Checked): Promise<{ stop: StageResult } | { produced: Checked }> {
  let hiddenOk = await verifyHidden(t, produced);
  const hasHidden = Object.keys(t.hidden).length > 0;
  if (!hiddenOk && hasHidden && !t.signals.some((s) => s.includes('leaked'))) {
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
        hiddenOk = await verifyHidden(t, c);
      }
    }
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
