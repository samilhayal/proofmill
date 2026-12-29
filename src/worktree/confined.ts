// One writer for every file a worker hands back (acceptance, reproduction, proof and hidden tests).
// Lexical checks are not enough: an existing symlink or junction anywhere on the destination path
// would carry the write outside the worktree. So each component is checked with lstat, links are
// refused, and the file is created exclusively (an existing file is never replaced).

import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TEST_FILE } from '../review/scans.ts';

export class ConfinedPathError extends Error {}

/** Relative, forward-slash, no traversal or special folders. */
export function insideRel(rel: string): string {
  const r = rel.replace(/\\/g, '/');
  if (path.isAbsolute(r) || /^[a-z]:/i.test(r) || r.toLowerCase().split('/').some((p) => ['..', '.', '', '.git', '.proofmill', 'node_modules'].includes(p))) {
    throw new ConfinedPathError(`path not allowed: ${rel}`);
  }
  return r;
}

/** The same, and a test file by name. */
export function testRel(rel: string): string {
  const r = insideRel(rel);
  if (!TEST_FILE.test(r)) throw new ConfinedPathError(`not a test file name: ${rel}`);
  return r;
}

function lstatOrNull(p: string) {
  try {
    return lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** Creates `rel` under `root`. Refuses links on the path and existing destinations. */
export function writeConfined(root: string, rel: string, content: string): string {
  return createInside(root, testRel(rel), content);
}

/** Creates any new file under `root`, with the same care. */
export function createInside(root: string, rel: string, content: string | Buffer): string {
  const r = insideRel(rel);
  const parts = r.split('/');
  let cur = path.resolve(root);
  const rootSt = lstatOrNull(cur);
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) throw new ConfinedPathError(`bad root ${root}`);
  for (const part of parts.slice(0, -1)) {
    cur = path.join(cur, part);
    const st = lstatOrNull(cur);
    if (!st) mkdirSync(cur);
    else if (st.isSymbolicLink() || !st.isDirectory()) throw new ConfinedPathError(`${r}: ${part} is a link or not a folder`);
  }
  const dest = path.join(cur, parts.at(-1)!);
  if (lstatOrNull(dest)) throw new ConfinedPathError(`${r} already exists; nothing here replaces a file`);
  writeFileSync(dest, content, { flag: 'wx' });
  return r;
}
