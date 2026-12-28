// Where a task or a team stands, saved after every stage, so a run that was cut off (closed window,
// sleep, an account at its limit) goes on from there instead of paying for the finished stages again.
// The record names the process that works on it: while that one lives, nobody else may go on with it.

import type { TestLock } from '../tests/lock.ts';
import type { Store } from '../store/db.ts';
import type { PartResult, Part } from './team.ts';
import { TaskError, type TaskOptions, type TaskReport } from './task-types.ts';

export type CheckpointKind = 'task' | 'ekip';

/** In order: each one means the stages before it are done and committed. */
export const STAGES = ['start', 'tests', 'produced', 'proven', 'reviewed'] as const;
export type Stage = (typeof STAGES)[number];

export interface Proven {
  id: number;
  test: string;
  names: string[];
  /** The finding as the worker who fixes it reads it. */
  claim: string;
}

export interface TaskState {
  head: string;
  testsCommit: string;
  acceptance: string[];
  minExecuted: number;
  rootCause: string;
  reproNames: string[];
  lock: TestLock;
  /** Of the hidden tests: if they are gone or changed, the task cannot be judged any more. */
  hiddenHash: string;
  testFamily?: string;
  signals: string[];
  proofPassed: number[];
  refuted: [number, string][];
  proven: Proven[];
  report: Pick<TaskReport, 'steps' | 'asks' | 'oneFamily' | 'decisions'>;
}

export interface TaskCheckpoint {
  stage: Stage;
  /** The commit the task started from. */
  base: string;
  /** Its work folder, which a killed process leaves behind. */
  tree: string;
  options: Pick<TaskOptions, 'mode' | 'request' | 'risk' | 'size' | 'ui' | 'alongside' | 'earlier' | 'rules' | 'by'>;
  state?: TaskState;
  /** Commit with the unfinished files of the run before. */
  partial?: string;
  /** The work folder has not been given the saved state yet: what lies in it is nobody's work. */
  bare?: boolean;
  /** Where a paused run left the task's branch. */
  tip?: string;
  /** Why it stopped, when the engine itself put it aside. */
  paused?: string;
}

export interface TeamCheckpoint {
  base: string;
  tree: string;
  parts: Part[];
  only?: string[];
  parallel: number;
  /** Part → its task, from the moment the task exists. */
  tasks: Record<string, number>;
  done: PartResult[];
  /** Tasks that passed and still have to join, with the exact commit that passed. */
  passed: Record<string, TaskReport>;
  /** The joined commit every check passed on; the branch must stand there. */
  head?: string;
}

type DataOf<K extends CheckpointKind> = K extends 'task' ? TaskCheckpoint : TeamCheckpoint;

/** A working run renews its record every minute; only a check it waits for can hold that up. */
const BEAT_MS = 60_000;
/** After this much silence the process id belongs to some other program by now. */
const LONGEST_SILENCE_MS = 2 * 3600_000;

/** Keeps the record fresh while its run works. Returns the way to stop. */
export function beat(store: Store, kind: CheckpointKind, id: number): () => void {
  const timer = setInterval(() => {
    try {
      store.db.prepare("UPDATE checkpoints SET at = datetime('now') WHERE kind = ? AND id = ? AND pid = ?").run(kind, id, process.pid);
    } catch {
      clearInterval(timer); // the store was closed: the run is over
    }
  }, BEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export function alive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function openCheckpoint<K extends CheckpointKind>(store: Store, kind: K, id: number, data: DataOf<K>): void {
  store.db.prepare("INSERT INTO checkpoints (kind, id, pid, data) VALUES (?, ?, ?, ?)").run(kind, id, process.pid, JSON.stringify(data));
}

/** Saves only while this process still owns the record; a run that was taken over cannot overwrite it. */
export function saveCheckpoint<K extends CheckpointKind>(store: Store, kind: K, id: number, data: DataOf<K>, o: { release?: boolean } = {}): boolean {
  return Number(store.db.prepare("UPDATE checkpoints SET data = ?, pid = ?, at = datetime('now') WHERE kind = ? AND id = ? AND pid = ?").run(JSON.stringify(data), o.release ? 0 : process.pid, kind, id, process.pid).changes) === 1;
}

/** `own`: only when this process still holds it; a run that was taken over must not drop its successor's record. */
export function dropCheckpoint(store: Store, kind: CheckpointKind, id: number, o: { own?: boolean } = {}): boolean {
  return Number(store.db.prepare('DELETE FROM checkpoints WHERE kind = ? AND id = ? AND (? = 0 OR pid = ?)').run(kind, id, o.own ? 1 : 0, process.pid).changes) === 1;
}

interface Row { kind: CheckpointKind; id: number; pid: number; data: string; at: string }

export interface Waiting<K extends CheckpointKind = CheckpointKind> {
  kind: K;
  id: number;
  /** Another process is still working on it. */
  busy: boolean;
  data: DataOf<K>;
}

const busy = (r: Row) => alive(r.pid) && Date.now() - Date.parse(`${r.at.replace(' ', 'T')}Z`) < LONGEST_SILENCE_MS;

export function checkpointOf<K extends CheckpointKind>(store: Store, kind: K, id: number): Waiting<K> | undefined {
  const r = store.db.prepare('SELECT * FROM checkpoints WHERE kind = ? AND id = ?').get(kind, id) as unknown as Row | undefined;
  return r && { kind, id, busy: busy(r), data: JSON.parse(r.data) as DataOf<K> };
}

/** Everything that can go on or is still running, the newest first; tasks of a listed team are left out. */
export function checkpoints(store: Store): Waiting[] {
  const rows = store.db.prepare('SELECT * FROM checkpoints ORDER BY at DESC, id DESC').all() as unknown as Row[];
  const all = rows.map((r) => ({ kind: r.kind, id: r.id, busy: busy(r), data: JSON.parse(r.data) as TaskCheckpoint | TeamCheckpoint }));
  const inTeam = new Set(all.flatMap((w) => (w.kind === 'ekip' ? Object.values((w.data as TeamCheckpoint).tasks) : [])));
  return all.filter((w) => w.kind === 'ekip' || !inTeam.has(w.id));
}

/** Takes a stopped run over. Two that try at once: one of them is refused. */
export function claimCheckpoint<K extends CheckpointKind>(store: Store, kind: K, id: number, recheckMs = BEAT_MS + 15_000): DataOf<K> {
  const r = store.db.prepare('SELECT * FROM checkpoints WHERE kind = ? AND id = ?').get(kind, id) as unknown as Row | undefined;
  if (!r) throw new TaskError(`${kind} ${id} has nothing to go on from: it is finished, was closed, or is older than this feature`);
  if (busy(r)) throw new TaskError(`${kind} ${id} is still running (process ${r.pid})`);
  // The process lives but is silent: either its number was reused, or the computer slept. A run that wakes up
  // renews its record within a minute, and then the guarded update below does not find the old time.
  if (alive(r.pid)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, recheckMs);
  const took = store.db.prepare("UPDATE checkpoints SET pid = ?, at = datetime('now') WHERE kind = ? AND id = ? AND pid = ? AND at = ?").run(process.pid, kind, id, r.pid, r.at);
  if (Number(took.changes) !== 1) throw new TaskError(`${kind} ${id} was just taken over by another process`);
  return JSON.parse(r.data) as DataOf<K>;
}
