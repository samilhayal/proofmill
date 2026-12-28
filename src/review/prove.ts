// Golden rule 1: a fix's test must break when the fix is taken back. In a throwaway
// worktree at the fix commit: the test must pass; with the fix files restored to the parent
// commit (tests kept) it must fail. Only then does the test count as evidence for the fix.

import { spawnSync } from 'node:child_process';
import { runGate, type Gate, type GateResult } from '../gates/gates.ts';
import { linkNodeModules, withReadWorktree, resolveCommit } from '../worktree/worktree.ts';
import type { Store } from '../store/db.ts';

const TEST_FILE = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/;

export interface ProofResult {
  ok: boolean;
  reason: string;
  fixCommit: string;
  revertedFiles: string[];
  withFix: GateResult;
  withoutFix?: GateResult;
  evidenceId?: number;
}

function changedFiles(repo: string, commit: string): string[] {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', `${commit}^`, commit], { cwd: repo, encoding: 'utf8', windowsHide: true });
  return (r.stdout ?? '').split('\0').filter(Boolean);
}

export async function proveFix(
  repo: string,
  o: {
    fixCommit: string;
    gate: Gate;
    fixFiles?: string[];
    /** The regression test(s) meant to catch this bug: without the fix all must be among the failures. */
    expectFailing?: string | string[];
    record?: { store: Store; taskId: number };
  },
): Promise<ProofResult> {
  const sha = resolveCommit(repo, o.fixCommit);
  const expected = o.expectFailing === undefined ? [] : [o.expectFailing].flat();
  const files = (o.fixFiles ?? changedFiles(repo, sha)).filter((f) => !TEST_FILE.test(f));
  const base = { fixCommit: sha, revertedFiles: files };
  return withReadWorktree(repo, sha, async (wt) => {
    linkNodeModules(wt);
    const withFix = runGate(wt.dir, o.gate);
    let res: ProofResult;
    if (!files.length) {
      res = { ...base, ok: false, reason: 'the commit changes only tests: nothing to take back', withFix };
    } else if (!withFix.ok || !withFix.valid) {
      res = { ...base, ok: false, reason: `test does not pass with the fix (${withFix.reason ?? 'failed'})`, withFix };
    } else {
      // Restore the fix files to the parent commit; files the fix added are removed.
      for (const f of files) {
        const inParent = spawnSync('git', ['cat-file', '-e', `${sha}^:${f}`], { cwd: wt.dir }).status === 0;
        const r = inParent
          ? spawnSync('git', ['checkout', `${sha}^`, '--', f], { cwd: wt.dir, encoding: 'utf8' })
          : spawnSync('git', ['rm', '-q', '-f', '--', f], { cwd: wt.dir, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`proof: could not take back ${f}: ${r.stderr}`);
      }
      const withoutFix = runGate(wt.dir, o.gate);
      // A real failure: the run finished as valid evidence, tests ran, at least one test failed,
      // and (when named) the intended regression test is among them. A timeout or crash is not.
      const t = withoutFix.tests;
      // Each named test needs a failure of its own; the longest names choose first.
      const left = [...(t?.failedNames ?? [])];
      const namedOk = [...expected].sort((a, b) => b.length - a.length).every((e) => {
        const i = left.includes(e) ? left.indexOf(e) : left.findIndex((n) => n.includes(e));
        return i >= 0 && left.splice(i, 1).length === 1;
      });
      const brokeProperly = !withoutFix.ok && withoutFix.valid && !!t && t.executed > 0 && t.failed > 0 && namedOk;
      res = brokeProperly
        ? { ...base, ok: true, reason: 'test passes with the fix and fails without it', withFix, withoutFix }
        : {
            ...base,
            ok: false,
            reason: withoutFix.ok
              ? 'test still passes without the fix: it does not test the fix'
              : t && t.failed > 0 && withoutFix.valid && !namedOk
                ? `without the fix other tests failed, not ${expected.join(', ')}`
                : `without the fix the run failed for another reason (${withoutFix.reason ?? 'no failing test'})`,
            withFix,
            withoutFix,
          };
    }
    if (o.record) {
      res.evidenceId = o.record.store.addEvidence({
        taskId: o.record.taskId,
        kind: 'proof',
        name: `revert-proof:${o.gate.name}`,
        stateId: sha,
        ok: res.ok,
        detail: { reason: res.reason, revertedFiles: files, withFix: withFix.tests, withoutFix: res.withoutFix?.tests },
      });
    }
    return res;
  });
}
