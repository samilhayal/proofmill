# Nothing a review found is dropped, and the code is not blamed for the computer

**Why it came up.** Only serious findings were proven and fixed; in the first real app eleven smaller ones ended in a report nobody read. A missing program or a lost network looked like broken code, and models were paid to repair it. And the owner's ban on a model was checked before the call, never after it.

**Decision.** Three guards, taken in idea from BMad Loop.

- Every open finding is sorted against today's code before the app counts as finished. A model may close one only with a line from the finding's own file, which the engine looks up again each time; without it the finding becomes work. A fix counts when a test with the finding's number failed before the work and passes after it.
- A failure that looks like the computer's is only a suspicion. It counts when the same check fails with the same words on the code from before the work, where it had passed. Then the task waits; no fix round, no stronger model.
- The engine reads which model a tool says it used. An answer from one the owner does not allow is dropped, and that account is not asked for it again while the program runs.

**What it costs.** One more model call when findings are open, and a second run of a check that looks sick. A tool that does not name its model cannot be checked. Whether a test really tests its finding is still judged by the review, not by the engine.
