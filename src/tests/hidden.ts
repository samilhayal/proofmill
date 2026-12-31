// Hidden acceptance tests. Part of the acceptance tests is never
// shown to the producer: the engine keeps them outside the repository and runs them only at
// verification, in a throwaway worktree at the producer's commit. Code that special-cases the
// visible tests fails the hidden ones (EvilGenie / ImpossibleBench: held-out tests catch hacks
// that pass visible ones).
//
// Limits: this is not secrecy against a determined process. Agents run with the user's file
// access, so the store lives outside the repo (not under .proofmill/, which a worktree can reach
// with ../..) and its path is never put in a prompt. A leak check flags a diff that contains
// hidden test titles or assertions.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGate, type Gate, type GateResult } from '../gates/gates.ts';
import { addedLines } from '../review/scans.ts';
import type { Store } from '../store/db.ts';
import { linkNodeModules, resolveCommit, withReadWorktree } from '../worktree/worktree.ts';
import { writeConfined } from '../worktree/confined.ts';

export function hiddenRoot(): string {
  return process.env.PROOFMILL_HIDDEN_DIR ?? path.join(os.homedir(), '.proofmill-hidden');
}

function taskDir(repo: string, taskId: number): string {
  const id = createHash('sha256').update(path.resolve(repo).toLowerCase()).digest('hex').slice(0, 16);
  return path.join(hiddenRoot(), id, String(taskId));
}

/** Relative, forward-slash, inside the repo, and a test file by name. */
function safeRel(rel: string): string {
  const r = rel.replace(/\\/g, '/');
  if (path.isAbsolute(r) || r.split('/').some((p) => p === '..' || p === '') || /^[a-z]:/i.test(r)) throw new Error(`hidden test path not allowed: ${rel}`);
  return r;
}

/** Stores hidden tests for a task (written by a family other than the producer's). */
export function saveHidden(repo: string, taskId: number, files: Record<string, string>): string[] {
  const dir = taskDir(repo, taskId);
  rmSync(dir, { recursive: true, force: true });
  const saved: string[] = [];
  for (const [rel, content] of Object.entries(files)) {
    const r = safeRel(rel);
    const full = path.join(dir, r);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
    saved.push(r);
  }
  return saved.sort();
}

export function loadHidden(repo: string, taskId: number): Record<string, string> {
  const dir = taskDir(repo, taskId);
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const full = path.join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[path.relative(dir, full).replace(/\\/g, '/')] = readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return out;
}

const TITLE = /\b(?:it|test|describe)\s*\(\s*(['"`])(.{6,}?)\1|\bdef\s+(test_\w{4,})|\bfunc\s+(Test\w{4,})/g;

/**
 * Added lines of the producer's diff that reveal hidden tests: a hidden test title, or a hidden
 * assertion line copied verbatim. Any hit means the hidden tests leaked and prove nothing.
 */
export function hiddenLeaks(diff: string, hidden: Record<string, string>): string[] {
  const titles = new Set<string>();
  const asserts = new Set<string>();
  for (const src of Object.values(hidden)) {
    for (const m of src.matchAll(TITLE)) titles.add(m[2] ?? m[3] ?? m[4]);
    for (const line of src.split('\n')) {
      const l = line.trim();
      if (l.length >= 20 && /\b(assert|expect|require\.Equal|assertEqual)\b/.test(l)) asserts.add(l);
    }
  }
  const hits: string[] = [];
  for (const a of addedLines(diff)) {
    const l = a.text.trim();
    const title = [...titles].find((t) => l.includes(t));
    if (title || asserts.has(l)) hits.push(`${a.file}:${a.line}`);
  }
  return hits;
}

/** Tests a set of files declares (skipped ones excluded); table-driven tests may run more, never fewer. */
export function declaredTests(files: Record<string, string>): number {
  let n = 0;
  for (const src of Object.values(files)) n += [...src.matchAll(/^\s*(?:it|test)(?:\.only|\.each\s*\([^\n]*?\)|\.each\s*`[^`]*`)?\s*\(|^\s*(?:async\s+)?def\s+test_\w+|^func\s+Test\w+/gm)].length;
  return n;
}

const CASE = /^\s*(?:it|test)(?:\.only)?\s*\(\s*(['"`])(.+?)\1|^\s*(?:async\s+)?def\s+(test_\w+)|^func\s+(Test\w+)/gm;

/** Names of the cases a test file declares; names built at run time (tables, templates) are left out. */
export function caseNames(src: string): string[] {
  return [...src.matchAll(CASE)].filter((m) => !/\$\{|%[sdifjoOp#]|\$\w/.test(m[2] ?? '')).map((m) => (m[2] ?? m[3] ?? m[4]).replace(/\\(.)/g, '$1'));
}

/** Project files a test file imports, relative to the repository. */
export function importsOf(file: string, src: string): string[] {
  return [...src.matchAll(/(?:from|import|require\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)].flatMap((m) => {
    const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file.replace(/\\/g, '/')), m[1]));
    return /\.\w+$/.test(rel) ? [rel] : [rel, `${rel}.ts`, `${rel}.tsx`, `${rel}.js`, `${rel}/index.ts`, `${rel}/index.js`];
  });
}

/** Why a rewritten test file checks less than the one it replaces; undefined when nothing was lost. */
export function weakerThan(before: string, after: string): string | undefined {
  const checks = (s: string) => s.match(/\b(?:assert|expect|require)\b(?:\.\w+)*\s*\(|^\s*assert\s/gm)?.length ?? 0;
  const now = new Set(caseNames(after));
  const lost = caseNames(before).filter((n) => !now.has(n));
  if (lost.length) return `drops test cases: ${lost.slice(0, 3).join(', ')}`;
  if (declaredTests({ f: after }) < declaredTests({ f: before })) return 'drops test cases';
  if (checks(after) < checks(before)) return `makes fewer checks (${checks(after)} instead of ${checks(before)})`;
  return undefined;
}

export interface HiddenRun {
  ran: boolean;
  result?: GateResult;
  /** Tests the run executed; the caller compares it with the visible-only count. */
  executed?: number;
  /** Hidden files that replaced a file of the same path in the producer's commit. */
  overwrote: string[];
  evidenceId?: number;
  reason?: string;
}

/**
 * Runs the producer's commit with the hidden tests added, in a throwaway worktree. The gate must
 * be the test gate; the visible tests run too, so a pass means both hold.
 */
export async function runHidden(repo: string, o: { taskId: number; commit: string; gate: Gate; record?: Store }): Promise<HiddenRun> {
  const hidden = loadHidden(repo, o.taskId);
  if (!Object.keys(hidden).length) return { ran: false, overwrote: [], reason: 'no hidden tests stored for this task' };
  const sha = resolveCommit(repo, o.commit);
  return withReadWorktree(repo, sha, async (wt) => {
    linkNodeModules(wt);
    // A hidden file never replaces a candidate file (that would test a different tree), and links
    // on its path are refused (they could carry the write out of the worktree).
    const overwrote = Object.keys(hidden).filter((rel) => existsSync(path.join(wt.dir, safeRel(rel))));
    if (overwrote.length) return { ran: false, overwrote, reason: `hidden test path already exists in the candidate: ${overwrote.join(', ')}` };
    for (const [rel, content] of Object.entries(hidden)) writeConfined(wt.dir, rel, content);
    const result = runGate(wt.dir, o.gate);
    const run: HiddenRun = { ran: true, result, overwrote, executed: result.tests?.executed };
    if (o.record) {
      run.evidenceId = o.record.addEvidence({
        taskId: o.taskId,
        kind: 'hidden',
        name: `hidden:${o.gate.name}`,
        stateId: sha,
        ok: result.ok && result.valid,
        detail: { tests: result.tests && { ...result.tests, ranNames: undefined }, reason: result.reason, overwrote },
      });
    }
    return run;
  });
}
