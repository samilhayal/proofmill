# More work on an existing app

The same checks hold as for an app built from nothing; the difference is that today's behaviour is protected.

1. `adopt --repo D`: calls no model and changes nothing. It says what can be tested, what is missing and which folders are risky. Then `--save`: it writes the
   agreement and design files that are missing (`Delivery: github`, `Chosen direction: current design`). It does not touch files that exist.
2. Finish the ✗ lines. If there are no tests, before new work write a few that hold how it behaves today: the most important path of a user, money and data.
   For the robot, write `proofmill.play.json` with the command that starts the app and make today's main path a flow. Commit.
3. Read the code and the screens; fill in "What stays" yourself and have the user confirm it in two sentences.
4. If it is clear what to do: one job `run`, several jobs `parts.json` and `team`, at night `night`. Its screens stay alike.
   The addition gets its own criteria: `needs --repo D --feature "what is wanted"`, and `--approved` when the user says yes.
5. If it is not clear, measure first: `play`, `ready`, `score`. Topics below 8 and ✗ lines are the list of work; with `research`, see
   what competitors do and users complain about, and offer the three most valuable jobs as choices.
6. If the design is to change from the ground up, `skill/detail/design.md`: a new direction is chosen and the `Chosen direction` line changes.
Live databases, migrations and live settings only with the user's plain approval for that very work.
