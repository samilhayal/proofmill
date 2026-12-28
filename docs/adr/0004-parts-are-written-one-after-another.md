# Parts of an app are written one after another

**Why it came up.** Writing in parallel is faster, but parts that do not see each other choose different names, layouts and data shapes.

**Decision.** The default is one writer at a time, each starting from the joined result of the earlier parts. `--parallel` is there for parts whose files, data and screens are truly separate. Every part is tested again after joining.

**What it costs.** A large app takes longer. In exchange there is one consistent code base and fewer conflicts.
