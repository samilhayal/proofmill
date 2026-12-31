# Proofmill: design

> Kept short and current (about 10 KB at most). Measurements: `bench/RESULTS.md`.

## Purpose

The user brings an idea, perhaps an unfinished one, and talks to a single model. That model sharpens the idea with questions and an
argument between models and settles it in a one-page agreement; then it becomes the foreman: it splits the work, runs the agents and
joins the results. The tests are written before the code by a model that does not write the code, which also reviews the work, and the
engine measures everything. Wrong work is never delivered as "done".

## Principles

1. **The proof is in code, not in a model's word.** Tests first, locked tests, hidden tests, a last check in a clean copy: the
   engine enforces them.
2. **Nobody reviews their own work.** The one who writes and the one who reviews come from different families. With one membership
   another session and model of the same family reviews; the report says that this is weaker.
3. **Evidence, not votes.** A serious finding changes code only with a failing test that shows it. A reviewer does not change
   code. Disagreements about the idea are not averaged, they go to the user.
4. **Machine first, model second.** Tests, lint and build run before a model reviews.
5. **Bans are enforced by the tool.** Push, deploy, live databases, secrets and blocked projects are closed; the engine refuses.
6. **Stay plain.** A new feature is added only when real use has hurt without it.

## Setup and roles

`setup` (`src/setup/`) finds accounts and models without spending tokens, suggests a table from the general knowledge in
`config/models.json` and shows it on one screen. The saved `~/.proofmill/settings.json` is the only source for everything: accounts, roles,
usage level, daily limit, how many workers at once, projects never to be touched. If the file is missing or broken the engine does not run.
**Saving is standing permission;** there is no question per call while work runs.

| Job | With several families | With one membership |
|---|---|---|
| Code | The model the user talks to; in a team the everyday model | The model the user talks to; in a team the everyday model (Sonnet) |
| Tests, code review, plan check | The family that does not write the code | The strong model (Opus), in its own session |
| Second eye (plan, tests, review) and security review | The third family; otherwise another model of the first reviewer's family | The other model |
| Idea | One voice per family | Three voices with different views |

The user can change every job (`code=claude:opus*3`). For jobs where the options are equal the share of usage decides the order; for tests,
reviews and hard code it does not. High effort is the first choice for no job.

**Models are also chosen per project** when development starts (`models --repo X`): pictures, texts, critical work, backup order, ceiling, banned models.
The project's table is in `.proofmill/modeller.json` and does not enter git. Accounts, daily limit, blocked projects and bans always come from
the setup as it is today. The ban and the ceiling are the job of the dispatcher, not of the table (`router/limits.ts`): a table that is old or edited by hand
cannot get past them either. Families are compared on three levels (`config/models.json`, `levels`); an unknown model counts as the strongest.

## The flow of one task (`proofmill run`)

Engine: `src/engine/task.ts` runs the order, the stages are in `src/engine/stages/`.

1. **Prepare:** a separate git worktree for the task, a baseline of the project's checks (gates).
2. **Tests first** (`tests-first`): the family that will not write the code writes, in one call, visible tests, hidden tests
   and, if the project has `proofmill.play.json`, the screen flows the robot plays. Visible tests and
   flows must newly fail on the present code; hidden ones are kept outside the repository. For screen work at low
   risk only the robot flows accept it. For debugging, a test that reproduces the fault, and the root cause.
   Then every test and flow in the tree is locked.
   From medium risk on, a second model tells the writer what it forgot and what it wrote wrongly; the writer accepts every point once
   or rejects it with a reason; no test can be weakened. Before the argument the tests pass a type check in a disposable copy;
   type errors are corrected in the same answer. Corrections come as small edits, not whole files (`tests/edits.ts`). At 60% of the token cap the argument closes.
3. **Produce** (`produce`): the worker writes, all checks run against the baseline. For every task the checks include
   a hygiene gate without a model (`gates/hygiene.ts`): known security holes,
   copied code, new exports nobody uses. A failed round gets only the error summary; if the same
   failure comes twice the work stops. Token cap: low 200k, medium 350k, high 600k (a cached token counts a tenth). When the worker's limit is full
   the next one in the table goes on in the same copy; the family that wrote the tests does not take over the code.
   A rule that two or more tasks of the project got stuck on is told to later workers at the start (`lessons.ts`, no model).
4. **Hidden tests** (`hidden`): run on the produced commit; if they fail, one round to generalise. For
   debugging, proof by taking the fix back.
5. **Blind review** (`review`): the reviewer does not see the writer's comments. It writes the test for a serious finding in the same
   answer and the engine runs it; a failing test proves the finding, proven ones are fixed in one round and
   verified again. A small change at low risk (`--size S`, at most 2 source files and 80 lines counted by git) skips the review.
   From medium risk on a second model reviews too, at high risk through the lens of security (never from the
   writer's family, except with one membership); findings are joined, the same place counts once. If at high risk
   the second review cannot be done the user decides; at medium it goes on with one.
   What one could not show with a test, the other tries once to refute or to write the test for (`rebut`). There
   is no vote: only a failing test changes code; a finding is dropped only when its own test passes and the other model refutes it too.
6. **Last check** (`final`): that exact commit passes all checks in a clean copy.
7. **Hand-over:** the local branch `proofmill/task-N` and the report `.proofmill/reports/task-N.md`.

States: `done` (everything verified), `waiting` (the decision is the user's), `unverified`
(there is work but it could not be verified), `failed` (the work could not be done).

The database and the settings keep the ids they had from the start (`tamamlandi`, `kod`, …); `src/words.ts` gives each its English word on the
way out and still reads the old commands on the way in. `src/papers.ts` does the same for the files of a project.

### Plan rules, shared decisions, back to the plan (`rules.ts`, `stages/replan.ts`)

- Lines `- K1: ...` in the plan are numbered rules. A task names its rules with `--rules`; if no visible test or
  robot flow carries that number in its name, the writer is asked once, and if there is still none it stops before code is written. At the end that test must have run and passed
  in the clean copy. The engine does the matching. Whether the test really measures the rule is the job of the second model that reads the tests.
- `docs/proofmill/decisions.md` goes to every model that tests, writes and reviews. The plan and the decisions are locked together with the tests.
  A writer who had to make a shared decision reports it with a `DECISION:` line; in a team the decisions of a joined part go to the next ones.
- If the same failure comes twice or the rounds run out, a model outside the writer's family looks: if the code is wrong, one more round; if the request or
  the test is wrong, `waiting` and the sentence to correct. Once per task. It does not see the hidden tests.

### Going on after an interruption (`checkpoint.ts`)

At the end of every stage the state is written to `state.db` and the commits under `refs/proofmill/task-N`: tests, code, proven findings,
review. `continue` puts the half-done files of the old folder into a commit, opens the new copy at the starting commit, takes the baseline
again and returns to the last finished stage. It does not trust a saved "passed" and runs the tests again. If the hidden tests are missing or
changed it does not go on. One process holds the record and renews it every minute; while it lives nobody else can take it. The budget is not reset.

## Team (`proofmill team`)

`src/engine/team.ts` reads the list in `docs/proofmill/parts.json` and by default has the parts made one after another: consistency
comes before speed. Writing at the same time is opened when the user wants it or the parts are really separate (`--parallel`).

- Every part goes through the whole flow above in its own copy; the worker knows the neighbouring jobs and their files.
- Parts that write the same file or folder (`files`) do not run at the same time; `after` says what is waited for.
- A finished part is added to the branch `proofmill/team-N` and all checks run there again: two parts that work alone
  can break together. A part that conflicts or breaks the whole stays on its own branch; the report gives the command that goes on with the rest.
- The user's branch is not touched.

## Delivery (`proofmill deliver`, `deliver.ts`)

The user chooses at the start what happens at the end, with the `Delivery:` line in the agreement: `branch`, `github`, `merge`, `push`. The line is read from the main branch;
if the work itself changes it, it is not delivered. The engine takes only the commit that passed (table `verified`), merges it with the main branch as it is today and
runs all checks again. To push, also: a passing test for every rule, no red check, no secret in the commit
history, no commit of the user that was not pushed. High risk needs `--approved`. A push is never forced and uses the user's
own git settings and hooks. In every case where it does not deliver no branch moves and the reason is written. First the remote branch moves, then the local one.

## Resources

- **Shared ledger** (`~/.proofmill/ledger.db`): every model call of every project, cached tokens apart.
- **Balancing Codex accounts:** the real use of the 5-hour and weekly window is read from each account's own session
  records (credential files are never read); an account above 95% and 98% is skipped.
- **Usage level:** `save` 10 calls and 400k tokens a day, `normal` 40 calls and 1.5M, `plenty` no limit. An account or model
  that is full is skipped, the work does not stop.
- **Call budget:** a number of calls per task; production cannot eat the share for verification.

## Security

- Workers get no secrets: environment variables pass through an allow list, `.env*` does not enter the context.
  The user's MCP servers are closed to workers: codex and claude ignore the user's settings, for agy
  `mcp(*)` is refused. agy takes the prompt from standard input (no command line limit).
  Text that goes into the context and tracked files are scanned for secrets: first our own short list, then
  gitleaks (if installed; `~/.proofmill/bin` or PATH). gitleaks skips values that look like examples on
  purpose, so our own list stays as the base.
- The number of tests is read from the runner's own JSON report (jest `--json`; for node:test a small reporter the engine
  writes); for scripts that are not plain and other runners the console text is read.
- Every worker works with its own git settings file (`GIT_CONFIG_GLOBAL`): a hook refuses push and there are no saved
  credentials. The user's own git settings do not change.
- Read calls run in a disposable copy; shared git data is compared before and after
  the call.
- MCP is off for workers.
- **Limit:** this is not a full sandbox; workers run with the user's file access.
  Projects `blocked` in the setup are refused; the list only grows, the setup never shortens it by itself.

## Commands

The full list is in [the guide](docs/guide.md#commands). Daily use is not by command but through the `proofmill` skill in a Claude Code or Codex
chat (`skill/SKILL.md`, installed by the setup).

## Known limits and what comes next

- With a runner that does not name its tests one by one (vitest, pytest, go, cargo) rules are matched to names in the files, and only count if all ran and passed.
- An interrupted review is done from the start; a finding proven by a test whose record was not finished makes the task wait.
- The flow was measured on one real app (2026-12-29); the corrections that came out of it have not been tried on a second one. The measure is a running app, time and tokens;
  if it cannot beat a single model used directly, Proofmill is given up.
- Team mode and the one-membership setup were tried with scripted workers, not with real models.
- It does not work in a project without tests; the starter adds the test setup from the first day.
- The robot's flows share one running app: in a project that keeps its data on a server they can affect each other. Every request answered
  with 4xx counts as a problem. A write request that the local app redirects outside (307/308) is not blocked.
- The token cap is looked at between rounds, it does not cut a single call in the middle.
- The robot sees only screens a flow leads to; it cannot read text drawn inside a canvas.
- The chat's own model is not bound to the table; the engine cannot choose it, it only limits what it starts itself.
- The robot tries only the web version of a phone app.
- The hygiene gate does not replace a security scanner; it catches a few known patterns.
- No sandbox; hidden tests are out of sight, not out of reach.
- "Proofmill is better than a single model" has not been proven (`bench/RESULTS.md`); what is proven is that wrong
  work does not pass as "done".
