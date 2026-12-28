// Final verification of the exact commit in a clean checkout (no ignored or stray files).

import { compareOtherGate, compareToBaseline } from '../../gates/baseline.ts';
import { runGate, type GateResult } from '../../gates/gates.ts';
import { auditPackages } from '../../gates/hygiene.ts';
import { linkNodeModules, withReadWorktree } from '../../worktree/worktree.ts';
import { passedNames, rulesWithoutTest } from '../rules.ts';
import type { StageResult, TaskRun } from '../task-run.ts';

export async function finalVerify(t: TaskRun): Promise<StageResult> {
  const finalOk = await withReadWorktree(t.o.repo, t.head, async (clean) => {
    linkNodeModules(clean);
    const problems: string[] = [];
    const oldRed: string[] = [];
    const runs = new Map<string, GateResult>();
    for (const g of t.gates) {
      const r = runGate(clean.dir, g, { store: t.store, taskId: t.taskId });
      runs.set(g.name, r);
      if (g === t.testGate) {
        const v = compareToBaseline(t.baseline, r);
        if (v.blocking) problems.push(`${g.name}: ${v.reason}`);
        if ((r.tests?.executed ?? 0) < t.minExecuted) problems.push(`${g.name}: fewer tests ran than with the acceptance tests`);
        else if (!r.ok) oldRed.push(g.name);
      } else {
        const v = compareOtherGate(t.baseRuns.get(g.name), r);
        if (v.blocking) problems.push(`${g.name}: ${v.reason}`);
        else if (v.stillRed) oldRed.push(g.name);
      }
    }
    const bare = rulesWithoutTest(t.rules, passedNames(clean.dir, t.gates, runs, t.trackedTests()));
    if (bare.length) problems.push(`no passing test carries rule ${bare.map((r) => r.id).join(', ')}`);
    t.log('final', !problems.length, problems.length ? `clean checkout fails: ${problems.join('; ')}` : oldRed.length ? `clean checkout of ${t.head.slice(0, 8)}: nothing new broke, but these checks were red before the task and still are: ${oldRed.join(', ')}` : `all gates pass in a clean checkout of ${t.head.slice(0, 8)}`);
    return !problems.length;
  });
  if (finalOk) {
    const audit = auditPackages(t.dir);
    if (audit) t.log('packages', !audit.error && !audit.serious.length, audit.error ? `known holes could not be checked: ${audit.error}` : audit.serious.length ? `known serious holes: ${audit.serious.join(', ')}` : 'no known serious hole in the packages that ship');
    if (audit?.serious.length) t.ask(`packages with known serious security holes: ${audit.serious.join(', ')}; update or replace them`);
  }
  return finalOk ? undefined : 'dogrulanmadi';
}
