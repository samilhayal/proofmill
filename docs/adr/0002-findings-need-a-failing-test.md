# A finding changes the code only through a failing test; there is no voting

**Why it came up.** Several models reviewing one change agree with each other easily, and confident findings are often wrong. Acting on each one costs rounds and can break working code.

**Decision.** The reviewer writes a test with every serious finding and the engine runs it. If it fails, the finding is proven and gets fixed. If not, another model tries once to refute or prove it. Votes are never counted.

**What it costs.** What cannot be shown by a test, such as taste or readability, does not block work. An open serious finding makes the task wait for the user.
