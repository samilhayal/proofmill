// Starting state: tests run before a task; tests that were already red and are
// unrelated do not block it, only newly broken tests do. When the runner does not name its
// failures, the engine cannot tell old red from new red and asks the owner instead of guessing.

import type { GateResult } from './gates.ts';

export interface Baseline {
  gate: string;
  stateId: string;
  ok: boolean;
  total?: number;
  failed?: number;
  failedNames?: string[];
}

export function baselineOf(r: GateResult): Baseline {
  return { gate: r.gate, stateId: r.stateId, ok: r.ok, total: r.tests?.total, failed: r.tests?.failed, failedNames: r.tests?.failedNames };
}

/** Failure text without what changes between two runs of the same failure: times and work folders. */
export function failureSignature(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/(?:[A-Za-z]:)?[^\s'"()]*[\\/]\.proofmill[\\/](?:worktrees|wt)[\\/][^\\/\s'"()]+/g, '<tree>')
    .replace(/(\(|\[|\b(?:in|time|duration|took|after):?\s+)\d+(?:[.,]\d+)?\s*(?:ms|s|sec|seconds)\b/gi, '$1<time>')
    .replace(/(\bduration_ms:?\s+)\d+(?:\.\d+)?/g, '$1<time>')
    .replace(/(\s)\d+(?:[.,]\d+)?\s*(?:ms|s)[ \t]*$/gm, '$1<time>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A check other than the tests (type check, lint, build). One that was already red cannot pass
 * silently: it is cleared only while it fails in exactly the same way; anything else may be new
 * breakage hiding behind the old one, so it blocks.
 */
export function compareOtherGate(before: GateResult | undefined, after: GateResult): { blocking: boolean; stillRed: boolean; reason: string } {
  // The robot's flows describe the wanted app and are written before the work: they must end green.
  if (after.kind === 'play' && !after.ok) return { blocking: true, stillRed: false, reason: after.reason ?? 'failed' };
  if (after.ok) return { blocking: false, stillRed: false, reason: 'passes' };
  if (!before || before.ok) return { blocking: true, stillRed: false, reason: after.reason ?? 'failed' };
  if (after.valid && before.valid && before.signature !== undefined && before.signature === after.signature) {
    return { blocking: false, stillRed: true, reason: 'fails exactly as it did before the task' };
  }
  return { blocking: true, stillRed: true, reason: 'was red before the task and now fails differently: new breakage cannot be ruled out' };
}

export interface BaselineVerdict {
  blocking: boolean;
  /** Blocking cannot be decided by the engine; the owner must look. */
  needsOwner: boolean;
  newFailures: string[];
  fixed: string[];
  stillFailing: string[];
  reason: string;
}

export function compareToBaseline(before: Baseline, after: GateResult): BaselineVerdict {
  const verdict = (v: Partial<BaselineVerdict> & { reason: string }): BaselineVerdict => ({
    blocking: false, needsOwner: false, newFailures: [], fixed: [], stillFailing: [], ...v,
  });
  // A run that cannot stand as evidence (timeout, launch failure, tree changed) is never cleared
  // by comparison, even if its failure names match the baseline.
  if (!after.valid) return verdict({ blocking: true, reason: after.reason ?? 'run is not valid evidence' });
  if (after.ok) {
    return verdict({ reason: before.ok ? 'green before and after' : 'was red, now green', fixed: before.failedNames ?? [] });
  }
  if (!after.tests) return verdict({ blocking: true, reason: after.reason ?? 'gate failed without a test summary' });
  if (after.tests.executed === 0) return verdict({ blocking: true, reason: 'zero tests ran' });
  // Red with no failing test means the runner itself failed (crash, config error, bail-out).
  if (after.tests.failed === 0) return verdict({ blocking: true, reason: after.reason ?? 'runner failed without a failing test' });
  if (before.ok) {
    return verdict({ blocking: true, newFailures: after.tests.failedNames, reason: `${after.tests.failed} test(s) broke` });
  }

  // Red before and after: compare by name. Two files may hold a test of the same name, so names are counted.
  const [was, now] = [before.failedNames ?? [], after.tests.failedNames];
  const namesKnown = was.length === (before.failed ?? -1) && now.length === after.tests.failed && (was.length > 0 || now.length > 0);
  if (!namesKnown) {
    return verdict({
      blocking: true,
      needsOwner: true,
      reason: `red before (${before.failed ?? '?'} failed) and after (${after.tests.failed} failed), but the runner does not name every failure; cannot tell new breakage from old`,
    });
  }
  const times = (list: string[], n: string) => list.filter((x) => x === n).length;
  const names = (list: string[]) => [...new Set(list)];
  const newFailures = names(now).filter((n) => times(now, n) > times(was, n));
  return verdict({
    blocking: newFailures.length > 0,
    newFailures,
    fixed: names(was).filter((n) => !now.includes(n)),
    stillFailing: names(now).filter((n) => was.includes(n)),
    reason: newFailures.length ? `${newFailures.length} newly broken test(s)` : 'only tests that were already red still fail',
  });
}
