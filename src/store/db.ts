// Durable factory state. One SQLite file per project: .proofmill/state.db.

import { weighted } from '../agents/parse-util.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export type Risk = 'low' | 'medium' | 'high';
export type TaskStatus = 'pending' | 'running' | 'tamamlandi' | 'dogrulanmadi' | 'basarisiz' | 'beklemede';
export type SpendKind = 'produce' | 'verify';

export interface TaskRow {
  id: number;
  run_id: number;
  title: string;
  risk: Risk;
  status: TaskStatus;
  budget_calls: number;
  verify_reserve: number;
}

export interface CallRecord {
  runId: number;
  taskId?: number;
  stepKey?: string;
  kind: SpendKind;
  agentId: string;
  family: string;
  model?: string;
  ok: boolean;
  inputTokens?: number;
  outputTokens?: number;
  estimated: boolean;
  durationMs: number;
  timedOut: boolean;
  rateLimited: boolean;
  error?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  mode TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt_ref TEXT,
  budget_calls INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  title TEXT NOT NULL,
  risk TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  budget_calls INTEGER NOT NULL,
  verify_reserve INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  task_id INTEGER,
  step_key TEXT,
  kind TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  family TEXT NOT NULL,
  model TEXT,
  ok INTEGER NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  estimated INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  timed_out INTEGER NOT NULL,
  rate_limited INTEGER NOT NULL,
  error TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS evidence (
  id INTEGER PRIMARY KEY,
  task_id INTEGER,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  state_id TEXT NOT NULL,
  ok INTEGER NOT NULL,
  detail TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS evidence_task ON evidence(task_id, state_id);
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL,
  severity TEXT NOT NULL,
  file TEXT,
  line INTEGER,
  claim TEXT NOT NULL,
  evidence TEXT,
  fix TEXT,
  reviewer TEXT NOT NULL,
  family TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'tespit',
  history TEXT NOT NULL DEFAULT '[]',
  fixed_state TEXT
);
CREATE TABLE IF NOT EXISTS checkpoints (
  kind TEXT NOT NULL,
  id INTEGER NOT NULL,
  pid INTEGER NOT NULL,
  data TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (kind, id)
);
CREATE TABLE IF NOT EXISTS verified (
  kind TEXT NOT NULL,
  id INTEGER NOT NULL,
  commit_id TEXT NOT NULL,
  base_id TEXT NOT NULL,
  risk TEXT NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE TABLE IF NOT EXISTS token_limit (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tokens INTEGER NOT NULL,
  after_call INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS calls_task ON calls(task_id);
CREATE INDEX IF NOT EXISTS calls_at ON calls(agent_id, at);
`;

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    const cols = this.db.prepare('PRAGMA table_info(calls)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'status')) this.db.exec("ALTER TABLE calls ADD COLUMN status TEXT NOT NULL DEFAULT 'done'");
    if (!cols.some((c) => c.name === 'cached_input_tokens')) this.db.exec('ALTER TABLE calls ADD COLUMN cached_input_tokens INTEGER');
    if (!cols.some((c) => c.name === 'ran_model')) this.db.exec('ALTER TABLE calls ADD COLUMN ran_model TEXT');
    const findingCols = (this.db.prepare('PRAGMA table_info(findings)').all() as { name: string }[]).map((c) => c.name);
    if (!findingCols.includes('fixed_state')) this.db.exec('ALTER TABLE findings ADD COLUMN fixed_state TEXT');
    if (!findingCols.includes('sorted')) this.db.exec('ALTER TABLE findings ADD COLUMN sorted TEXT'); // what `leftovers` decided (engine/leftover.ts)
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  static forProject(root: string): Store {
    return new Store(path.join(root, '.proofmill', 'state.db'));
  }

  close(): void {
    this.db.close();
  }

  createRun(r: { mode: string; title: string; budgetCalls: number; promptRef?: string }): number {
    const res = this.db
      .prepare('INSERT INTO runs (mode, title, prompt_ref, budget_calls) VALUES (?, ?, ?, ?)')
      .run(r.mode, r.title, r.promptRef ?? null, r.budgetCalls);
    return Number(res.lastInsertRowid);
  }

  runBudget(runId: number): number {
    const row = this.db.prepare('SELECT budget_calls FROM runs WHERE id = ?').get(runId) as { budget_calls: number } | undefined;
    if (!row) throw new Error(`run ${runId} not found`);
    return row.budget_calls;
  }

  createTask(t: { runId: number; title: string; risk: Risk; budgetCalls: number; verifyReserve: number }): number {
    if (t.verifyReserve > t.budgetCalls) throw new Error('verification reserve exceeds task budget');
    const res = this.db
      .prepare('INSERT INTO tasks (run_id, title, risk, budget_calls, verify_reserve) VALUES (?, ?, ?, ?, ?)')
      .run(t.runId, t.title, t.risk, t.budgetCalls, t.verifyReserve);
    return Number(res.lastInsertRowid);
  }

  task(id: number): TaskRow {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    if (!row) throw new Error(`task ${id} not found`);
    return row;
  }

  setTaskStatus(id: number, status: TaskStatus): void {
    this.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, id);
  }

  /** Final status, only while the task is still running (an abandoned task is not overwritten). */
  finishTask(id: number, status: TaskStatus): boolean {
    return Number(this.db.prepare("UPDATE tasks SET status = ? WHERE id = ? AND status = 'running'").run(status, id).changes) === 1;
  }

  /** The exact commit that passed everything, and the one it was built on: the only thing `deliver` hands over. */
  markVerified(kind: 'task' | 'ekip', id: number, commit: string, base: string, risk: Risk): void {
    this.db.prepare('INSERT OR REPLACE INTO verified (kind, id, commit_id, base_id, risk) VALUES (?, ?, ?, ?, ?)').run(kind, id, commit, base, risk);
  }

  verified(kind: 'task' | 'ekip', id: number): { commit: string; base: string; risk: Risk } | undefined {
    const r = this.db.prepare('SELECT commit_id, base_id, risk FROM verified WHERE kind = ? AND id = ?').get(kind, id) as { commit_id: string; base_id: string; risk: Risk } | undefined;
    return r && { commit: r.commit_id, base: r.base_id, risk: r.risk };
  }

  /** Marks a running task failed, atomically; false when it already finished. */
  abandonTask(id: number): boolean {
    return Number(this.db.prepare("UPDATE tasks SET status = 'basarisiz' WHERE id = ? AND status IN ('running', 'pending')").run(id).changes) === 1;
  }

  /** Raise risk only; risk never goes down during a task. */
  raiseRisk(id: number, risk: Risk): Risk {
    const order: Risk[] = ['low', 'medium', 'high'];
    const current = this.task(id).risk;
    const next = order.indexOf(risk) > order.indexOf(current) ? risk : current;
    if (next !== current) this.db.prepare('UPDATE tasks SET risk = ? WHERE id = ?').run(next, id);
    return next;
  }

  // ── Evidence ──
  addEvidence(e: { taskId?: number; kind: string; name: string; stateId: string; ok: boolean; detail?: unknown }): number {
    const r = this.db
      .prepare('INSERT INTO evidence (task_id, kind, name, state_id, ok, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(e.taskId ?? null, e.kind, e.name, e.stateId, e.ok ? 1 : 0, e.detail === undefined ? null : JSON.stringify(e.detail));
    return Number(r.lastInsertRowid);
  }

  evidenceById(id: number): { id: number; taskId: number | null; kind: string; name: string; stateId: string; ok: boolean } | undefined {
    const r = this.db.prepare('SELECT id, task_id, kind, name, state_id, ok FROM evidence WHERE id = ?').get(id) as
      | { id: number; task_id: number | null; kind: string; name: string; state_id: string; ok: number }
      | undefined;
    return r && { id: r.id, taskId: r.task_id, kind: r.kind, name: r.name, stateId: r.state_id, ok: r.ok === 1 };
  }

  /**
   * Charges a call to the budget before it starts. The row stays "pending" until completeCall;
   * a crash leaves it pending, so it still counts against every limit.
   */
  reserveCall(c: Pick<CallRecord, 'runId' | 'taskId' | 'stepKey' | 'kind' | 'agentId' | 'family' | 'model'>): number {
    const res = this.db
      .prepare(
        `INSERT INTO calls (run_id, task_id, step_key, kind, agent_id, family, model, ok, estimated, duration_ms, timed_out, rate_limited, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, 0, 0, 0, 'pending')`,
      )
      .run(c.runId, c.taskId ?? null, c.stepKey ?? null, c.kind, c.agentId, c.family, c.model ?? null);
    return Number(res.lastInsertRowid);
  }

  completeCall(id: number, r: { cachedInputTokens?: number; ranModel?: string } & Pick<CallRecord, 'ok' | 'inputTokens' | 'outputTokens' | 'estimated' | 'durationMs' | 'timedOut' | 'rateLimited' | 'error'>): void {
    this.db
      .prepare(
        `UPDATE calls SET ok = ?, input_tokens = ?, cached_input_tokens = ?, output_tokens = ?, estimated = ?, duration_ms = ?, timed_out = ?,
           rate_limited = ?, error = ?, ran_model = ?, status = 'done' WHERE id = ?`,
      )
      .run(r.ok ? 1 : 0, r.inputTokens ?? null, r.cachedInputTokens ?? null, r.outputTokens ?? null, r.estimated ? 1 : 0, r.durationMs, r.timedOut ? 1 : 0, r.rateLimited ? 1 : 0, r.error ?? null, r.ranModel ?? null, id);
  }

  /** Tokens of each finished call of a task, in order; cached input kept apart. */
  spendOf(taskId: number): { step: string; agent: string; input: number; cached: number; output: number; estimated: boolean }[] {
    const rows = this.db
      .prepare("SELECT step_key, agent_id, input_tokens AS i, cached_input_tokens AS c, output_tokens AS o, estimated AS e FROM calls WHERE task_id = ? AND status = 'done' ORDER BY id")
      .all(taskId) as { step_key: string | null; agent_id: string; i: number | null; c: number | null; o: number | null; e: number }[];
    // Some CLIs report cached tokens beside the input, not inside it; never show a negative rest.
    return rows.map((r) => ({ step: r.step_key ?? '?', agent: r.agent_id, input: Math.max(r.i ?? 0, r.c ?? 0), cached: r.c ?? 0, output: r.o ?? 0, estimated: r.e === 1 }));
  }

  /**
   * What a task has used, as its token cap counts it: a cached token costs about a tenth of a new one,
   * so it counts a tenth. Claude reports cached tokens beside the input, the others inside it.
   */
  weightedTokens(taskId: number): number {
    return this.weigh('task_id = ?', taskId);
  }

  private weigh(where: string, ...args: (string | number)[]): number {
    const rows = this.db.prepare(`SELECT family, input_tokens AS i, cached_input_tokens AS c, output_tokens AS o FROM calls WHERE ${where}`).all(...args) as { family: string | null; i: number | null; c: number | null; o: number | null }[];
    return Math.round(rows.reduce((n, r) => n + weighted(r.family, { inputTokens: r.i ?? 0, cachedInputTokens: r.c ?? 0, outputTokens: r.o ?? 0 }), 0));
  }

  /** The owner's limit for everything this project spends from now on; undefined takes it away. `more` raises it and keeps the count. */
  setTokenLimit(tokens: number | undefined, more = false): void {
    if (tokens === undefined) this.db.exec('DELETE FROM token_limit');
    else if (more) this.db.prepare('UPDATE token_limit SET tokens = tokens + ? WHERE id = 1').run(tokens);
    else this.db.prepare('INSERT OR REPLACE INTO token_limit (id, tokens, after_call) VALUES (1, ?, (SELECT COALESCE(MAX(id), 0) FROM calls))').run(tokens);
  }

  /** The project's limit, what is used of it, and what calls that still run are expected to cost. */
  tokenLimit(): { tokens: number; used: number; running: number } | undefined {
    const l = this.db.prepare('SELECT tokens, after_call FROM token_limit WHERE id = 1').get() as { tokens: number; after_call: number } | undefined;
    if (!l) return undefined;
    // A call cut off long ago never reports back; it is not waited for.
    const open = this.db.prepare("SELECT kind FROM calls WHERE status = 'pending' AND id > ? AND at > datetime('now', '-1 hour')").all(l.after_call) as { kind: SpendKind }[];
    return { tokens: l.tokens, used: this.weigh('id > ?', l.after_call), running: open.reduce((n, c) => n + this.usualCost(c.kind), 0) };
  }

  /** What a call of this kind has cost here lately; before anything is known, a careful guess. */
  usualCost(kind: SpendKind): number {
    const ids = (this.db.prepare("SELECT id FROM calls WHERE status = 'done' AND ok = 1 AND kind = ? AND input_tokens > 0 ORDER BY id DESC LIMIT 10").all(kind) as { id: number }[]).map((r) => r.id);
    return ids.length ? Math.round(this.weigh(`id IN (${ids.join(',')})`) / ids.length) : 40_000;
  }

  /** Finished failed calls for one step: the only evidence that allows escalation. */
  failedAttempts(taskId: number, stepKey: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE task_id = ? AND step_key = ? AND status = 'done' AND ok = 0").get(taskId, stepKey) as { n: number }).n;
  }

  countCalls(where: { runId?: number; taskId?: number; kind?: SpendKind }): number {
    const clauses: string[] = [];
    const args: (number | string)[] = [];
    if (where.runId !== undefined) { clauses.push('run_id = ?'); args.push(where.runId); }
    if (where.taskId !== undefined) { clauses.push('task_id = ?'); args.push(where.taskId); }
    if (where.kind !== undefined) { clauses.push('kind = ?'); args.push(where.kind); }
    const sql = `SELECT COUNT(*) AS n FROM calls${clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''}`;
    return (this.db.prepare(sql).get(...args) as { n: number }).n;
  }

  rateLimitedSince(agentId: string, since: string): boolean {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM calls WHERE agent_id = ? AND rate_limited = 1 AND at >= ?').get(agentId, since) as { n: number };
    return r.n > 0;
  }

  /** Usage of one agent since a UTC timestamp ('YYYY-MM-DD HH:MM:SS'). */
  agentUsageSince(agentId: string, since: string): { calls: number; tokens: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS calls, COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0)), 0) AS tokens
         FROM calls WHERE agent_id = ? AND at >= ?`,
      )
      .get(agentId, since) as { calls: number; tokens: number };
    return row;
  }
}
