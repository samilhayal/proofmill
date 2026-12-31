// Every project the factory worked in on this computer, for the one page that shows them all. A project
// is noted when a command names it; one that lies beside a noted one and has the factory's records counts too.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSettings, settingsPath } from '../setup/settings.ts';

const file = () => path.join(path.dirname(settingsPath()), 'projeler.json');
const key = (repo: string) => (process.platform === 'win32' ? path.resolve(repo).toLowerCase() : path.resolve(repo));
export const idOf = (repo: string): string => createHash('sha256').update(key(repo)).digest('hex').slice(0, 12);

const RECORDS = ['state.db', 'ihtiyac.json', 'ihtiyac-taslak.json', path.join('night', 'live.json'), path.join('gece', 'canli.json')];
/** When the factory last wrote something here; undefined where it never worked. */
export function lastAt(repo: string): number | undefined {
  const at = RECORDS.flatMap((f) => { try { return [statSync(path.join(repo, '.proofmill', f)).mtimeMs]; } catch { return []; } });
  return at.length ? Math.max(...at) : undefined;
}

function noted(): string[] {
  try {
    const x = JSON.parse(readFileSync(file(), 'utf8')) as unknown;
    return Array.isArray(x) ? x.filter((p): p is string => typeof p === 'string' && path.isAbsolute(p)) : [];
  } catch {
    return [];
  }
}

/** Never stops the command it is called from: the list is only for the page. */
export function note(dir: string): void {
  try {
    const repo = path.resolve(dir);
    const inside = (parent: string) => key(repo).startsWith(key(parent) + path.sep);
    // Work copies and throwaway folders are no projects of the owner.
    if (!existsSync(repo) || inside(os.tmpdir()) || repo.split(path.sep).includes('.proofmill')) return;
    const all = noted();
    if (all.some((p) => key(p) === key(repo))) return;
    mkdirSync(path.dirname(file()), { recursive: true });
    const tmp = `${file()}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...all, repo], null, 1));
    renameSync(tmp, file());
  } catch {
    /* the page misses one name */
  }
}

/** Newest first. `also`: shown whether the factory worked there or not. */
export function projects(also?: string): string[] {
  const blocked = readSettings().blockedProjects.map((b) => b.toLowerCase());
  const known = [...noted(), ...(also ? [path.resolve(also)] : [])];
  const beside = [...new Set(noted().map((p) => path.dirname(p)))].flatMap((d) => {
    try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)); } catch { return []; }
  });
  const all = new Map([...beside, ...known].map((p) => [key(p), p]));
  return [...all.values()].filter((p) => !blocked.some((b) => p.toLowerCase().includes(b))).map((p) => ({ p, at: lastAt(p) })).filter((x) => x.at !== undefined || (also && key(x.p) === key(also)))
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).map((x) => x.p);
}
