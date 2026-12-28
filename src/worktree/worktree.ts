// Disposable git worktrees. A worktree separates files, it is not a
// sandbox; the guarantees here are:
// - it is opened at a verified commit and checked to really sit there before any agent runs;
// - tracked secret files or secret-looking content stop the task before an agent sees them;
// - agents' git processes get a hooks path whose pre-push hook refuses every push;
// - read calls can run in a throwaway copy, so a write by a non-enforcing CLI (agy) is discarded.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitleaksScan, isSecretPath, redactKnown } from '../security/redact.ts';

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? '', err: (r.stderr ?? '') + (r.error ? r.error.message : '') };
}

const FACTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export class WorktreeError extends Error {}

export interface Worktree {
  dir: string;
  base: string;
  repo: string;
}

/** Full sha of a commit-ish, or throws. */
export function resolveCommit(repo: string, ref: string): string {
  const r = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!r.ok || !/^[0-9a-f]{40}$/.test(r.out.trim())) throw new WorktreeError(`not a commit: ${ref}`);
  return r.out.trim();
}

const NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** A checkout never changes its git folder; every gate asks for it. */
const commonDirs = new Map<string, string>();

/**
 * Keeps the factory's folder out of the target repo's status without touching any tracked file:
 * a line in .git/info/exclude (local to this clone, never committed).
 */
export function excludeFactoryDir(repo: string): void {
  const common = commonDirs.get(repo) ?? git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).out.trim();
  if (!common) return;
  commonDirs.set(repo, common);
  const file = path.join(common, 'info', 'exclude');
  const cur = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (/^\/?\.proofmill\/?$/m.test(cur)) return;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}.proofmill/\n`);
}

export function worktreesDir(repo: string): string {
  return path.join(repo, '.proofmill', 'worktrees');
}

/**
 * Opens a detached worktree at `base` and verifies HEAD there equals the resolved base sha
 * (a worktree opened from the wrong base never starts work).
 */
export function createWorktree(repo: string, o: { name: string; base: string }): Worktree {
  if (!NAME.test(o.name)) throw new WorktreeError(`bad worktree name ${JSON.stringify(o.name)}`);
  const sha = resolveCommit(repo, o.base);
  const parent = worktreesDir(repo);
  mkdirSync(parent, { recursive: true });
  const dir = path.join(parent, o.name);
  if (existsSync(dir)) throw new WorktreeError(`worktree ${o.name} already exists`);
  const add = git(repo, ['worktree', 'add', '--detach', dir, sha]);
  if (!add.ok) throw new WorktreeError(`git worktree add failed: ${add.err.trim()}`);
  const wt = { dir, base: sha, repo };
  try {
    excludeFactoryDir(repo);
    const head = git(dir, ['rev-parse', 'HEAD']).out.trim();
    if (head !== sha) throw new WorktreeError(`worktree opened at ${head}, expected ${sha}`);
  } catch (e) {
    removeWorktree(wt); // setup failed after git created it: no handle reaches the caller
    throw e;
  }
  return wt;
}

export function removeWorktree(wt: Worktree): void {
  // Unlink a node_modules junction first so removal never descends into the main checkout's copy.
  const nm = path.join(wt.dir, 'node_modules');
  try {
    if (lstatSync(nm).isSymbolicLink()) rmSync(nm, { force: true });
  } catch {
    /* absent */
  }
  git(wt.repo, ['worktree', 'remove', '--force', wt.dir]);
  if (existsSync(wt.dir)) rmSync(wt.dir, { recursive: true, force: true });
  git(wt.repo, ['worktree', 'prune']);
}

export interface SecretHit {
  file: string;
  reason: 'secret file' | 'secret content' | 'unscannable';
}

/** Larger files cannot be checked cheaply; they count as hits, so a person looks (never skipped). */
const MAX_SCAN_BYTES = 32 * 1024 * 1024;

/**
 * Tracked files that hold or look like credentials.
 * Any hit means the task does not start; the owner decides.
 */
export function scanTrackedSecrets(dir: string): SecretHit[] {
  const ls = git(dir, ['ls-files', '-z']);
  if (!ls.ok) throw new WorktreeError(`cannot list tracked files for the secret scan: ${ls.err.trim()}`);
  const files = ls.out.split('\0').filter(Boolean);
  const hits: SecretHit[] = [];
  // Text files go to gitleaks in one run; each one's first line is remembered to map findings back.
  const batch: string[] = [];
  const starts: { line: number; file: string }[] = [];
  let line = 1;
  for (const f of files) {
    if (isSecretPath(f)) {
      hits.push({ file: f, reason: 'secret file' });
      continue;
    }
    const full = path.join(dir, f);
    try {
      const st = lstatSync(full);
      if (!st.isFile()) continue; // symlinks are checked where they point, as tracked files
      if (st.size > MAX_SCAN_BYTES) {
        hits.push({ file: f, reason: 'unscannable' });
        continue;
      }
      const buf = readFileSync(full);
      if (buf.subarray(0, 8192).includes(0)) continue; // binary
      const text = buf.toString('utf8');
      if (redactKnown(text).count > 0) {
        hits.push({ file: f, reason: 'secret content' });
        continue;
      }
      const body = text.endsWith('\n') ? text : `${text}\n`;
      starts.push({ line, file: f });
      batch.push(body);
      line += body.split('\n').length - 1;
    } catch {
      hits.push({ file: f, reason: 'unscannable' });
    }
  }
  let leaks;
  try {
    leaks = gitleaksScan(batch.join(''));
  } catch (e) {
    throw new WorktreeError(`secret scan failed: ${(e as Error).message}`);
  }
  for (const l of leaks) {
    const at = starts.findLast((s) => s.line <= l.line);
    if (at && !hits.some((h) => h.file === at.file)) hits.push({ file: at.file, reason: 'secret content' });
  }
  return hits;
}

/** A hooks folder whose pre-push hook refuses every push. */
export function ensureNoPushHooks(root: string): string {
  const dir = path.join(root, '.proofmill', 'hooks');
  mkdirSync(dir, { recursive: true });
  const hook = path.join(dir, 'pre-push');
  writeFileSync(hook, '#!/bin/sh\necho "proofmill: agents may not push; the engine pushes after approval" >&2\nexit 1\n');
  try {
    chmodSync(hook, 0o755);
  } catch {
    /* Windows: git for Windows runs hooks through sh regardless */
  }
  return dir;
}

/**
 * Environment for an agent's git: hooks that refuse every push and no stored credentials. A config
 * file instead of the user's global one, which it includes first, so the user's own git is
 * untouched. The same settings go in GIT_CONFIG_PARAMETERS (what `git -c` uses), because a project's
 * own config, such as husky's core.hooksPath, beats the global file. Not GIT_CONFIG_KEY_n: codex
 * drops variables with KEY in the name.
 */
export function agentGitEnv(root: string = FACTORY): Record<string, string> {
  const hooks = ensureNoPushHooks(root).replace(/\\/g, '/');
  const file = path.join(root, '.proofmill', 'agent.gitconfig');
  const text = `[include]\n\tpath = ~/.gitconfig\n[core]\n\thooksPath = "${hooks}"\n[credential]\n\thelper =\n[push]\n\tdefault = nothing\n`;
  if (!existsSync(file) || readFileSync(file, 'utf8') !== text) writeFileSync(file, text);
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return { GIT_CONFIG_GLOBAL: file, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_PARAMETERS: [`core.hooksPath=${hooks}`, 'credential.helper=', 'push.default=nothing'].map(q).join(' ') };
}

/**
 * Engine-run checks in a fresh worktree need installed dependencies. Links the main checkout's
 * node_modules (junction on Windows) instead of installing: no network, no install scripts.
 * Only for worktrees the engine itself runs gates in; agent worktrees install their own.
 */
export function linkNodeModules(wt: Worktree): boolean {
  const src = path.join(wt.repo, 'node_modules');
  const dst = path.join(wt.dir, 'node_modules');
  if (!existsSync(src) || existsSync(dst)) return false;
  symlinkSync(src, dst, 'junction');
  return true;
}

let readSeq = 0;

/**
 * Runs `fn` in a throwaway worktree at `base` and always removes it. Whatever a read call writes
 * there is discarded; the caller still gets the read-guard verdict from runAgent.
 */
export async function withReadWorktree<T>(repo: string, base: string, fn: (wt: Worktree) => Promise<T>): Promise<T> {
  const wt = createWorktree(repo, { name: `read-${process.pid}-${Date.now()}-${readSeq++}`, base });
  try {
    // Agents and gates run here too, so the same secret check as a task worktree applies.
    const hits = scanTrackedSecrets(wt.dir);
    if (hits.length) throw new WorktreeError(`tracked secrets in ${base}: ${hits.map((h) => `${h.file} (${h.reason})`).join(', ')}; not opened`);
    return await fn(wt);
  } finally {
    removeWorktree(wt);
  }
}

/** Opens a task worktree and refuses to hand it over when tracked secrets are present. */
export function openTaskWorktree(repo: string, o: { name: string; base: string }): Worktree {
  const wt = createWorktree(repo, o);
  let hits;
  try {
    hits = scanTrackedSecrets(wt.dir);
  } catch (e) {
    removeWorktree(wt);
    throw e;
  }
  if (hits.length) {
    removeWorktree(wt);
    throw new WorktreeError(`tracked secrets in ${o.base}: ${hits.map((h) => `${h.file} (${h.reason})`).join(', ')}; task not started`);
  }
  return wt;
}
