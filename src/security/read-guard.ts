// Engine-level read-only check. CLI flags are not trusted alone: the probe showed agy writing
// files in `--mode plan`. Before a read-mode call the runner snapshots the working directory;
// afterwards any added, removed or changed file is a violation.
//
// Detection only. Reverting is done by running read calls in disposable worktrees (step 3).

import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.proofmill']);
// Inside .git only hooks and config matter: a planted hook runs on the next git command.
const GIT_WATCH = new Set(['hooks', 'config', 'info']);
const MAX_FILES = 20_000;

export type Snapshot = Map<string, string>;

export function snapshot(root: string): Snapshot {
  const snap: Snapshot = new Map();
  const walk = (dir: string): void => {
    if (snap.size >= MAX_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const inGitRoot = path.basename(dir) === '.git';
      if (inGitRoot && !GIT_WATCH.has(e.name)) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full);
      } else if (e.isFile()) {
        try {
          const s = statSync(full);
          snap.set(path.relative(root, full), `${s.size}:${s.mtimeMs}`);
        } catch {
          // vanished during walk
        }
      }
      if (snap.size >= MAX_FILES) return;
    }
  };
  walk(root);
  return snap;
}

export function diffSnapshots(before: Snapshot, after: Snapshot): string[] {
  const changes: string[] = [];
  for (const [file, sig] of after) {
    if (!before.has(file)) changes.push(`added ${file}`);
    else if (before.get(file) !== sig) changes.push(`changed ${file}`);
  }
  for (const file of before.keys()) if (!after.has(file)) changes.push(`removed ${file}`);
  return changes;
}
