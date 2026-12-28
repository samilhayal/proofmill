// What keeps going wrong in this project, told to the next worker before it starts. Counted from the
// engine's own failed checks, so it costs no model call: a rule that failed in two or more tasks is
// repeated, one that stopped happening drops out by itself.

import type { Store } from '../store/db.ts';

const KIND = 'lesson';
const TASKS = 2;
const DAYS = 45;
const MOST = 5;

/** The general rule behind one failure, without the file, the names and the code of this one case. */
export function ruleOf(failure: string): string | undefined {
  const [first] = failure.split('\n');
  const ts = /error (TS\d+): ([^\n]+)/.exec(failure);
  if (ts) return `type error ${ts[1]}: ${general(ts[2])}`;
  const m = /^\S+:\d+ ([^:]+): (.*)$/.exec(first) ?? /^\S+:\d+ (copied code): /.exec(first);
  if (!m) return undefined; // a failing test says something about this task only
  const fix = /\(([^()]*)\)$/.exec(m[2] ?? '')?.[1];
  return `${m[1]}${fix && m[1].startsWith('security') ? ` (${fix})` : ''}`;
}

const general = (s: string) => s.replace(/'[^']*'|"[^"]*"/g, '…').slice(0, 140);

export function noteFailures(store: Store, taskId: number, stateId: string, failures: string[]): void {
  for (const rule of new Set(failures.map(ruleOf).filter((r) => r !== undefined))) store.addEvidence({ taskId, kind: KIND, name: rule, stateId, ok: false });
}

export function lessons(store: Store): string[] {
  const rows = store.db
    .prepare(`SELECT name, COUNT(DISTINCT task_id) AS n FROM evidence WHERE kind = ? AND at >= datetime('now', ?) GROUP BY name HAVING n >= ? ORDER BY n DESC, name LIMIT ?`)
    .all(KIND, `-${DAYS} days`, TASKS, MOST) as { name: string; n: number }[];
  return rows.map((r) => `- ${r.name} — failed the checks in ${r.n} earlier tasks`);
}
