# Finish: full product and score

The scope may be small; everything in it is made ready for real users. In this order:

1. `play --repo D`, then `look --repo D` (up to two rounds of fixes).
2. `ready --repo D`: calls no model. Tests, the rules of the plan, every screen size, the screens for first opening, empty, waiting, error and no internet,
   accessibility, opening speed, icon, privacy page, and store pictures for a phone app. Never say "finished" while there is a ✗; fix it and run it again.
   - The robot needs flows with these names for the state screens: `state-first-opening`, `state-empty`, `state-loading` (`{"net":"slow"}`),
     `state-error` (`{"net":"fail"}`), `state-offline` (`{"net":"offline"}`).
   - If one is really not needed, in `docs/proofmill/full-product.md`: `- state-error: not needed, because the app uses no network`. Only the network and empty
     states, `store` and `privacy` can be passed over like this. Tell the user the reason.
   - ☐ lines (real phone, store approval) are steps for the user; never write them as done.
   - If the line **Findings left by the reviews** is ✗, `leftovers --repo D`: another model compares every finding the reviews left open with today's code
     (already fixed, not a fault, to be fixed, can be left, the user's decision). For those to be fixed, run the `team` command it prints.
     Ask the user about the rest in one message with choices; write the answer with `--close ID --why "…"` or `--fix ID --why "…"`.
     Never close a finding without the user saying so.
3. `score --repo D`: two models score apart by the criteria of the approved list of needs, or without one by design, technology, code, performance, security, first moment (hook) and coming back (retention),
   then argue once. The lower score counts. Turn the "to do" lines of every topic below 8 into work, then run 1, 2 and 3 again; the second
   time only what was below 8 is scored again. Two rounds of improvement at most; if something is still below 8, say the score and the reason, and the user decides.
   - A score is an opinion, not proof. The score for coming back is a guess until real users arrive; say it like that.
   - Never raise a score in a way that tricks the user (false urgency, guilt, hidden costs).
4. `deliver`, then the delivery message: the running app, screens, scores, what was not tested, the user's own steps.
