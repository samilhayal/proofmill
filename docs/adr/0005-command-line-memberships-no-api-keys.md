# Use the command-line tools people already have, not API keys

**Why it came up.** Paying for each token on top of a membership is what keeps people from letting several models check each other.

**Decision.** Proofmill starts `claude`, `codex` and `agy` with the sign-in they already have. It never reads credential files, and it keeps its own count of calls and tokens.

**What it costs.** We depend on the output formats and limits of those tools, which change. One adapter per tool keeps that in a single file. A token cap can only be checked between calls; inside a call there are a time limit and, for some calls, a limit on tool use.
