# Measurements

Setup: `bench/` (mini-shop, 5 tasks, referee tests the workers never see), `node bench/run.ts`.

## Rounds 1 and 2 (2026-12-19)

- Two arms: proofmill, and a single codex call with the same request ("direct").
- Round 1: proofmill 1/5, direct 2/5. Proofmill lost to faults of the engine: an error with agy's read-only
  copy, no fallback for JSON that could not be read, no stop when the same failure came again (one task used 632k tokens).
- Corrections: agy's read calls run in a disposable copy (the call is refused if shared git data changes);
  a structured answer that cannot be read is asked for once more, then the next step of the policy;
  if the same failure comes twice the work stops and the user is asked; a token cap per task
  (low 200k, medium 350k, high 600k); worker instructions return files only inside JSON
  (the root of agy's JSON failure in the repro step: 4 of 5 → 0 of 3).
- Round 2 (the 4 failed tasks, proofmill only): 3/4. Together: proofmill 4/5, direct 2/5; the cost per task
  is about 100k for both, per correct task about 120k for proofmill and 250k for direct. The 3 wrong tasks of direct
  came back as "done"; Proofmill's failures came back as "failed".
- Limits: a small sample (5 tasks, one run) that varies a lot; the agy reviewer reported no finding, so its value
  was not measured. Accounts were balanced per project; there was no shared ledger yet.
- Review (codex, 2 parts): 155,788 + 116,919 input tokens; 11 real findings corrected (empty diff
  artifact, no second question in the proof step, the cap not looked at before the first round, a repeat
  signature of only the first line, bench selectors not checked, the measurement could count calls of other
  processes). The real answer to the critical finding (a reading worker can write outside its copy) is a sandbox;
  for now shared git data is compared before and after the call.

## An honest reading (outside review, 2026-12-19)

- The engine was corrected after the failures of round 1 on these same 5 tasks, and round 2 ran on the same tasks with only
  the proofmill arm. So "4/5 against 2/5" does not prove that Proofmill is better.
- What is proven: Proofmill did not deliver wrong work as "done"; the 3 wrong tasks of the single codex came back as
  "done". That comes from how the engine is built (hidden tests, a check in a clean copy).
- There will be no larger synthetic measurement; the real one is the first real app.
- The agy reviewer reported no finding in any measured review; since policy v5 Claude Sonnet reviews
  GPT's code.
