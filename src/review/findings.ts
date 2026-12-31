// Finding lifecycle: tespit → kanitlandi → duzeltildi → dogrulandi. Only evidence moves a finding:
// - kanitlandi needs a recorded run that shows it (a failing test),
// - duzeltildi is only reachable from kanitlandi: no code change for an unproven finding,
// - duzeltildi records the code state of the fix; dogrulandi needs passing evidence recorded for
//   exactly that state (a green run from before the fix proves nothing about it).
// Transitions are atomic (BEGIN IMMEDIATE + status check), so two actors cannot both move one finding.

import type { Store } from '../store/db.ts';
import { shown } from '../words.ts';

export type FindingStatus = 'tespit' | 'kanitlandi' | 'duzeltildi' | 'dogrulandi';
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'preference';

const NEXT: Partial<Record<FindingStatus, FindingStatus>> = { tespit: 'kanitlandi', kanitlandi: 'duzeltildi', duzeltildi: 'dogrulandi' };

export interface Proof {
  /** Evidence row id (gate, proof test, command output). */
  evidenceId?: number;
  /** For duzeltildi: the code state (gates.stateId) that holds the fix. */
  stateId?: string;
  note?: string;
}

export interface FindingRow {
  id: number;
  task_id: number;
  severity: Severity;
  file: string | null;
  line: number | null;
  claim: string;
  evidence: string | null;
  fix: string | null;
  reviewer: string;
  family: string;
  status: FindingStatus;
  history: string;
  fixed_state: string | null;
}

export class FindingError extends Error {}

export function addFinding(
  store: Store,
  f: { taskId: number; severity: Severity; file?: string; line?: number; claim: string; evidence?: string; fix?: string; reviewer: string; family: string },
): number {
  const r = store.db
    .prepare('INSERT INTO findings (task_id, severity, file, line, claim, evidence, fix, reviewer, family) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(f.taskId, f.severity, f.file ?? null, f.line ?? null, f.claim, f.evidence ?? null, f.fix ?? null, f.reviewer, f.family);
  return Number(r.lastInsertRowid);
}

function getFinding(store: Store, id: number): FindingRow {
  const row = store.db.prepare('SELECT * FROM findings WHERE id = ?').get(id) as FindingRow | undefined;
  if (!row) throw new FindingError(`finding ${id} not found`);
  return row;
}

export function findingsOf(store: Store, taskId: number): FindingRow[] {
  return store.db.prepare('SELECT * FROM findings WHERE task_id = ? ORDER BY id').all(taskId) as unknown as FindingRow[];
}

/** Moves a finding one step on. Its evidence must come from the same task. */
export function transition(store: Store, id: number, to: FindingStatus, proof: Proof): FindingRow {
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const row = transitionIn(store, id, to, proof);
    store.db.exec('COMMIT');
    return row;
  } catch (err) {
    if (store.db.isTransaction) store.db.exec('ROLLBACK');
    throw err;
  }
}

function transitionIn(store: Store, id: number, to: FindingStatus, proof: Proof): FindingRow {
  const f = getFinding(store, id);
  if (NEXT[f.status] !== to) throw new FindingError(`finding ${id}: ${shown(f.status)} → ${shown(to)} is not allowed`);
  if (to === 'duzeltildi') {
    if (!proof.stateId?.trim()) throw new FindingError(`finding ${id}: "fixed" needs the code state of the fix`);
  } else {
    if (!proof.evidenceId) throw new FindingError(`finding ${id}: ${to} needs recorded evidence`);
    const e = store.evidenceById(proof.evidenceId);
    if (!e || e.taskId !== f.task_id) throw new FindingError(`finding ${id}: evidence ${proof.evidenceId} is not from task ${f.task_id}`);
    if (to === 'dogrulandi' && !e.ok) throw new FindingError(`finding ${id}: verified needs passing evidence`);
    if (to === 'dogrulandi' && e.stateId !== f.fixed_state) throw new FindingError(`finding ${id}: evidence ${proof.evidenceId} is for state ${e.stateId}, not the fix state ${f.fixed_state}`);
  }
  const history = [...(JSON.parse(f.history) as unknown[]), { from: f.status, to, proof, at: new Date().toISOString() }];
  const r = store.db
    .prepare('UPDATE findings SET status = ?, history = ?, fixed_state = ? WHERE id = ? AND status = ?')
    .run(to, JSON.stringify(history), to === 'duzeltildi' ? proof.stateId! : f.fixed_state, id, f.status);
  if (r.changes !== 1) throw new FindingError(`finding ${id} changed while moving it; read it again`);
  return getFinding(store, id);
}

/** Serious findings that stop a task: proven ones not yet verified fixed, and unproven ones (never dropped silently). */
export function gatekeeping(store: Store, taskId: number): { blocking: FindingRow[]; unproven: FindingRow[] } {
  const serious = findingsOf(store, taskId).filter((f) => f.severity === 'critical' || f.severity === 'high');
  return {
    blocking: serious.filter((f) => f.status === 'kanitlandi' || f.status === 'duzeltildi'),
    unproven: serious.filter((f) => f.status === 'tespit'),
  };
}
