// A part that keeps failing goes back to the plan. A model that did not write the code reads the request,
// the locked tests and the failures, and says which of them is wrong. Wrong code: its hint buys one more
// round. A wrong or unclear request: the work stops here, with the sentence the plan needs, because more
// rounds against a wrong plan only burn tokens. It never sees the hidden tests, so it cannot leak them.

import { assemblePrompt } from '../../context/assemble.ts';
import { redactSecrets } from '../../security/redact.ts';
import * as P from '../prompts.ts';
import type { TaskRun } from '../task-run.ts';

const line = (s: string, max = 600) => redactSecrets(s).text.replace(/\s+/g, ' ').trim().slice(0, max);

/** 'plan' when the plan must change (the report says how), a hint when the code is wrong, `wrongTest` when a locked test is, undefined when nobody could say. */
export async function askThePlan(t: TaskRun, failures: string[]): Promise<'plan' | { hint: string } | { wrongTest: string; park: () => void } | undefined> {
  if (t.overCap('plan-return')) return undefined;
  const tests = t.acceptance.map((f) => `## ${f}\n${t.readTest(f)}`).join('\n\n');
  const diff = t.git(t.dir, ['diff', '--cached', t.testsCommit]).out;
  const prompt = assemblePrompt({
    stepTemplate: P.DIAGNOSE,
    context: [P.section('request', t.o.request), t.decisions, tests && P.section('acceptance_tests', tests), P.section('failures', failures.join('\n\n')), P.section('diff', redactSecrets(diff).text.slice(0, 40_000)), P.section('repo_map', t.map())].filter(Boolean).join('\n\n'),
  });
  let answer;
  try {
    const { r } = await t.schemaCall('plan_check', () => t.packetCall(prompt, P.DIAGNOSE_SCHEMA), 'plan-return', 'verify');
    if (!r.ok) return undefined;
    answer = r.result.output as { cause: 'code' | 'request' | 'test'; where: string; problem: string; who_decides: 'planner' | 'owner'; suggestion: string };
  } catch (e) {
    t.log('plan-return', false, (e as Error).message); // nobody here may judge it: the task stops as it did before
    return undefined;
  }
  const [where, problem, suggestion] = [line(answer.where, 200), line(answer.problem), line(answer.suggestion)];
  if (answer.cause === 'code') {
    t.log('plan-return', true, `the plan holds, the code is wrong: ${problem}`);
    return { hint: `\n\nAnother model read the request, the tests and your change. What it says is wrong in the code: ${problem} Suggested: ${suggestion}` };
  }
  const cause = answer.cause;
  const park = () => {
    t.report.replan = { cause, where, problem, owner: answer.who_decides === 'owner', suggestion };
    t.log('plan-return', false, `back to the plan (${answer.cause === 'test' ? 'a test is wrong' : 'the request is wrong or unclear'}): ${where}: ${problem}`);
    t.ask(`${answer.who_decides === 'owner' ? 'the owner decides' : 'correct the plan, then run this part again'}: ${where}: ${problem} → ${suggestion}`);
  };
  if (answer.cause === 'test' && answer.who_decides !== 'owner') return { wrongTest: `${where}: ${problem} ${suggestion}`, park };
  park();
  return 'plan';
}
