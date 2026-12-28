# Delivery is chosen at the start, and the engine carries it out

**Why it came up.** Finished work waited on its branch for the owner to read a report and merge it, so nobody could leave it running overnight.

**Decision.** One line in the agreement says where finished work goes: its branch, the main branch, or the main branch and GitHub. The engine follows it, not a model, and only for the exact commit that passed, after every check passes again together with the main branch as it is now. A push is never forced. High-risk work is never pushed without a yes for that work.

**What it costs.** Work is held back more often than a person would hold it, for example when a commit under it is not on GitHub yet. And a push may update a live site by itself; the engine can only warn about that.
