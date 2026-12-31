# Night: "build it, test it, I am going to sleep"

Before they go to bed, in one message:

1. Are the plan and the parts ready: `plan-check` says READY, `parts.json` is committed, `Chosen direction` is written. If not, those first.
2. Ask now for everything that needs an answer before the morning (money, accounts, taste). Put a part that waits for a decision at the end.
3. `night --repo D --dry`: who writes, who keeps watch. Then in the background `night --repo D --hours 9`. At night workers always write the
   code; it does not wait for you even if the setup says the chat writes.
   Look at the GitHub line it prints at the start: if it has a `!` (no repository, commits that were not pushed), solve it before they sleep; otherwise the work stays only on this computer.
4. Open the page once: in the background `panel --repo D --open`. The computer has to stay on and awake; say so.
5. **Then sleep yourself.** Do not wait, poll or look whether it is finished: you are told when the command ends. Running a model while waiting wastes tokens.

The engine waits by itself. The watch (Sonnet) wakes only when a part is stuck, when the whole app misses something or scores below 8, or when nothing has
moved for hours; it reads a short status page. If it cannot settle it, Opus is asked. If an account is full the work moves to another; if all are full
the engine sleeps until one opens. With a computer problem (program missing, internet gone, disk full) it does not try to fix code: it waits, tries again and
writes it in the morning summary. It also has the findings left by the reviews sorted and fixed. The user's decisions wait for the morning, the rest goes on.

In the morning: read `.proofmill/night/morning.md` and pass it on briefly: what is finished, what was tested, the scores, what is left, what is needed from them (all in one message, with choices).
If it was cut off, do not start `night --repo D` again; first `continue --repo D`.
