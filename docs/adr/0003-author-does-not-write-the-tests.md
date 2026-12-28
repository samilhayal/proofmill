# The author of the code does not write its tests

**Why it came up.** A model that writes both repeats the same misunderstanding in both. A model that sees the tests may write code that only satisfies them.

**Decision.** Another model family writes the tests before the code. They must fail first, then they are locked. Some stay hidden, and a failure there is reported without showing the test.

**What it costs.** One more model call per task. With a single membership the other side is a separate session of the same family, which is weaker; the report says so. Hidden means out of sight, not out of reach: there is no sandbox.
