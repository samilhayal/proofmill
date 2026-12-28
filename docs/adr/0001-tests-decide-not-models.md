# Tests decide what is done, not models

**Why it came up.** A model says "done" about work that does not run. In our first measurement a single model handed over three wrong results out of five as finished.

**Decision.** Only the engine gives the status `tamamlandi` (done), after every check has passed on that exact commit in a clean checkout. No model can set it.

**What it costs.** A project without a test command cannot be used. A bug no test looks at still gets through.
