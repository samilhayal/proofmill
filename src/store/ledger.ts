// The shared usage ledger (DESIGN "Ortak defter"). One file for every project and process on this
// machine, so account balancing and the Claude guard see all factory calls, not only the calls of
// the project at hand. It also keeps the last real rate-limit reading of each codex account, read
// from that account's own session logs (factory calls and the owner's own use both write them).
//
// Location: PROOFMILL_LEDGER, else ~/.proofmill/ledger.db. Under `node --test` it is in memory unless
// PROOFMILL_LEDGER says otherwise, so tests never touch the real ledger.

import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import type { AccountLimits, LimitWindow } from '../agents/types.ts';

export type { LimitWindow };

export interface UsageSource {
  /** Calls and tokens (input + output) of one account since a UTC 'YYYY-MM-DD HH:MM:SS'. */
  agentUsageSince(agentId: string, since: string): { calls: number; tokens: number };
  /** True when the account hit a rate limit at or after `since`. */
  rateLimitedSince(agentId: string, since: string): boolean;
}

export interface LimitReading {
  agentId: string;
  /** When the reading was taken (ISO). */
  at: string;
  primary?: LimitWindow;
  secondary?: LimitWindow;
  source: string;
}

const SQL_NOW = "strftime('%Y-%m-%d %H:%M:%S','now')";

export class Ledger implements UsageSource {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS calls (
        id INTEGER PRIMARY KEY,
        at TEXT NOT NULL DEFAULT (${SQL_NOW}),
        agent_id TEXT NOT NULL,
        model TEXT,
        project TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        ok INTEGER,
        input_tokens INTEGER,
        cached_input_tokens INTEGER,
        output_tokens INTEGER,
        rate_limited INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS limits (agent_id TEXT PRIMARY KEY, at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tries (
        at TEXT NOT NULL DEFAULT (${SQL_NOW}),
        role TEXT NOT NULL,
        model TEXT NOT NULL,
        effort TEXT NOT NULL,
        ok INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS calls_agent_at ON calls(agent_id, at);
    `);
  }

  /** Records a call as it starts, so calls still running count too. */
  start(c: { agentId: string; model?: string; project?: string }): number {
    const r = this.db.prepare('INSERT INTO calls (agent_id, model, project) VALUES (?, ?, ?)').run(c.agentId, c.model ?? null, c.project ?? null);
    return Number(r.lastInsertRowid);
  }

  /**
   * Checks a limit and records the call in one write transaction, so two processes cannot both
   * take the last slot. Returns the row id, or the refusal reason.
   */
  startGuarded(c: { agentId: string; model?: string; project?: string }, guard: (usage: UsageSource) => { ok: boolean; reason?: string }): { id: number } | { refused: string } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const d = guard(this);
      if (!d.ok) {
        this.db.exec('ROLLBACK');
        return { refused: d.reason ?? 'limit reached' };
      }
      const id = this.start(c);
      this.db.exec('COMMIT');
      return { id };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  complete(id: number, r: { ok: boolean; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; rateLimited: boolean }): void {
    this.db
      .prepare("UPDATE calls SET status = 'done', ok = ?, input_tokens = ?, cached_input_tokens = ?, output_tokens = ?, rate_limited = ? WHERE id = ?")
      .run(r.ok ? 1 : 0, r.inputTokens ?? null, r.cachedInputTokens ?? null, r.outputTokens ?? null, r.rateLimited ? 1 : 0, id);
  }

  agentUsageSince(agentId: string, since: string): { calls: number; tokens: number } {
    return this.db
      .prepare('SELECT COUNT(*) AS calls, COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0)), 0) AS tokens FROM calls WHERE agent_id = ? AND at >= ?')
      .get(agentId, since) as { calls: number; tokens: number };
  }

  rateLimitedSince(agentId: string, since: string): boolean {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM calls WHERE agent_id = ? AND rate_limited = 1 AND at >= ?').get(agentId, since) as { n: number };
    return r.n > 0;
  }

  /** What the account itself last said about how full it is; the owner's own use is in it. */
  noteLimits(agentId: string, l: AccountLimits, now = new Date()): void {
    // A reading may name one window only; what is known of the other one stays.
    const { primary, secondary } = this.limits(agentId) ?? {};
    l = { ...(primary ? { primary } : {}), ...(secondary ? { secondary } : {}), ...l };
    this.db.prepare('INSERT INTO limits (agent_id, at, data) VALUES (?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET at = excluded.at, data = excluded.data').run(agentId, now.toISOString(), JSON.stringify(l));
  }

  limits(agentId: string): LimitReading | undefined {
    const r = this.db.prepare('SELECT at, data FROM limits WHERE agent_id = ?').get(agentId) as { at: string; data: string } | undefined;
    return r && { agentId, at: r.at, ...(JSON.parse(r.data) as AccountLimits), source: 'ledger' };
  }

  /** Whether the first go of this model and effort at this job was good enough. */
  noteTry(role: string, model: string, effort: string | undefined, ok: boolean): void {
    this.db.prepare('INSERT INTO tries (role, model, effort, ok) VALUES (?, ?, ?, ?)').run(role, model, effort ?? '', ok ? 1 : 0);
  }

  /** The last month's first goes, newest ten: at least four, and half of them or more were not good enough. */
  oftenStuck(role: string, model: string, effort: string | undefined): boolean {
    const r = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(1 - ok), 0) AS bad FROM (SELECT ok FROM tries WHERE role = ? AND model = ? AND effort = ? AND at >= strftime('%Y-%m-%d %H:%M:%S','now','-30 days') ORDER BY rowid DESC LIMIT 10)`).get(role, model, effort ?? '') as { n: number; bad: number };
    return r.n >= 4 && r.bad * 2 >= r.n;
  }

  close(): void {
    this.db.close();
  }
}

let shared: Ledger | undefined;

export function ledgerPath(): string {
  // Tests never open a ledger file by default, whatever the environment says.
  if (process.env.NODE_TEST_CONTEXT) return ':memory:';
  if (process.env.PROOFMILL_LEDGER) return process.env.PROOFMILL_LEDGER;
  return path.join(os.homedir(), '.proofmill', 'ledger.db');
}

/** The process-wide ledger, opened on first use. */
export function openLedger(): Ledger {
  shared ??= new Ledger(ledgerPath());
  return shared;
}

// ── Codex rate-limit readings ───────────────────────────────────────────────────────────────

const TAIL_BYTES = 512 * 1024;
/** Session files searched for the newest readings (a week of normal use). */
const SESSION_SCAN = 40;

export function tail(file: string): string {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** Newest session files of a CODEX_HOME (sessions/YYYY/MM/DD/rollout-*.jsonl), newest first. */
export function newestSessions(codexHome: string, max: number): string[] {
  const root = path.join(codexHome, 'sessions');
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const desc = (dir: string) => readdirSync(dir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name));
  for (const y of desc(root).filter((d) => d.isDirectory())) {
    for (const m of desc(path.join(root, y.name)).filter((d) => d.isDirectory())) {
      for (const d of desc(path.join(root, y.name, m.name)).filter((d) => d.isDirectory())) {
        for (const f of desc(path.join(root, y.name, m.name, d.name)).filter((f) => f.isFile() && f.name.endsWith('.jsonl'))) {
          out.push(path.join(root, y.name, m.name, d.name, f.name));
          if (out.length >= max) return out;
        }
      }
    }
  }
  return out;
}

const windowOf = (w: unknown): LimitWindow | undefined => {
  const o = w as { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown } | null;
  if (!o || typeof o.used_percent !== 'number' || typeof o.resets_at !== 'number') return undefined;
  return { usedPercent: o.used_percent, windowMinutes: typeof o.window_minutes === 'number' ? o.window_minutes : 0, resetsAt: o.resets_at };
};

/**
 * The latest rate-limit reading in an account's session logs, or undefined when there is none.
 * Only session logs are read; never auth files.
 */
export function readCodexLimits(agentId: string, codexHome: string): LimitReading | undefined {
  // Newest valid reading per window: an event may carry only one window, or none.
  let primary: { w: LimitWindow; at: string; src: string } | undefined;
  let secondary: { w: LimitWindow; at: string; src: string } | undefined;
  for (const file of newestSessions(codexHome, SESSION_SCAN)) {
    let text: string;
    try {
      text = tail(file);
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0 && !(primary && secondary); i--) {
      if (!lines[i].includes('"rate_limits"')) continue;
      try {
        const ev = JSON.parse(lines[i]) as { timestamp?: string; payload?: { rate_limits?: { primary?: unknown; secondary?: unknown } } };
        const rl = ev.payload?.rate_limits;
        if (!rl || !ev.timestamp) continue;
        const p = windowOf(rl.primary);
        const s = windowOf(rl.secondary);
        if (p && (!primary || ev.timestamp > primary.at)) primary = { w: p, at: ev.timestamp, src: path.basename(file) };
        if (s && (!secondary || ev.timestamp > secondary.at)) secondary = { w: s, at: ev.timestamp, src: path.basename(file) };
      } catch {
        // a cut first line or a partial write; keep looking
      }
    }
    if (primary && secondary) break; // files are newest first: older files cannot be newer
  }
  if (!primary && !secondary) return undefined;
  const at = [primary?.at, secondary?.at].filter((x): x is string => !!x).sort().at(-1)!;
  return { agentId, at, primary: primary?.w, secondary: secondary?.w, source: (primary ?? secondary)!.src };
}

/** Percent used in a window right now: 0 once the window has reset. */
export function usedNow(w: LimitWindow | undefined, now = new Date()): number | undefined {
  if (!w) return undefined;
  return w.resetsAt * 1000 <= now.getTime() ? 0 : w.usedPercent;
}
