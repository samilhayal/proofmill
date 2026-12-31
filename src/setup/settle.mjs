// `npx github:<owner>/proofmill` runs from npm's cache, where Node does not read TypeScript and which
// npm may empty at any time. So the program first puts itself in a lasting place and goes on from there.
// Plain JavaScript: it runs before the Node version is of any use.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

export const fromCache = (dir) => dir.split(/[\\/]/).includes('node_modules');

const nameOf = (dir) => {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).name;
  } catch {
    return undefined;
  }
};

/** Notes and downloaded tools the program keeps beside itself; an update leaves them. */
const KEPT = ['.proofmill', 'tools', 'node_modules'];

/** Copies the program from `from` to `to`, over an older copy of itself. */
export function settle(from, to) {
  const old = existsSync(to) ? readdirSync(to) : [];
  if (old.length && nameOf(to) !== 'proofmill') throw new Error(`${to} holds something else; move it away or set PROOFMILL_APP to another folder`);
  // package.json is there from first to last: a copy that was cut off is still known as ours the next time.
  for (const f of old) if (!KEPT.includes(f) && f !== 'package.json') rmSync(path.join(to, f), { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  if (!old.length) cpSync(path.join(from, 'package.json'), path.join(to, 'package.json'));
  for (const f of readdirSync(from)) if (!KEPT.includes(f) && f !== 'package.json') cpSync(path.join(from, f), path.join(to, f), { recursive: true });
  cpSync(path.join(from, 'package.json'), path.join(to, 'package.json'));
  return { updated: old.length > 0 };
}
