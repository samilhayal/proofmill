// Finished work also goes to GitHub, so a broken disk does not take a night with it. Three things live
// here: opening a private repository, sending a branch, and what stops a branch from going out. A branch
// of its own changes nobody's main branch; it still goes only to a repository known to be private, and is
// kept back when it holds a secret, when commits of the owner would go out with it unasked, or when a push to any branch goes live by itself.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { gitleaksScan, isSecretPath, redactKnown } from '../security/redact.ts';
import { ensureNoPushHooks } from '../worktree/worktree.ts';
import { makeGit, type Git } from './task-run.ts';
import { TaskError } from './task-types.ts';

export interface Ran { ok: boolean; out: string; err: string }
const run = (cmd: string, args: string[], cwd: string, timeout: number): Ran => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GH_PROMPT_DISABLED: '1' } });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr || r.error?.message || '').trim() };
};

/** The owner's own git: their sign-in and their own pre-push checks, never a question on a terminal. */
export const ownGit = (cwd: string, args: string[], timeout = 600_000): Ran => run('git', args, cwd, timeout);
export type Gh = (args: string[], cwd: string) => Ran;
const ownGh: Gh = (args, cwd) => run('gh', args, cwd, 120_000);

export const NO_ORIGIN = 'this project has no GitHub repository yet: proofmill github --repo';

/** Why nothing can be sent to origin, or undefined. What is read must be what is written to; https and ssh addresses of one place are the same. */
export function originTrouble(git: Git, repo: string): string | undefined {
  const urls = (...how: string[]) => git(repo, ['remote', 'get-url', '--all', ...how, 'origin'], [0, 2, 128]).out.trim().split(/\r?\n/).filter(Boolean).map((u) => u.replace(/^\w+:\/\/([^@/]*@)?|^[^@/\\]+@/, '').replace(':', '/').replace(/\/+/g, '/').replace(/(\.git)?\/?$/, '').toLowerCase());
  const to = urls('--push');
  if (!to.length) return NO_ORIGIN;
  return to.length !== 1 || to[0] !== urls()[0] ? 'origin is pushed to another place than it is read from, or to several' : undefined;
}

/** Whether origin is a private GitHub repository. Not known counts as no. */
export function isPrivate(repo: string, gh: Gh = ownGh): boolean {
  const url = ownGit(repo, ['remote', 'get-url', 'origin']);
  if (!url.ok || !/github\.com[:/]/i.test(url.out)) return false;
  const r = gh(['repo', 'view', url.out, '--json', 'isPrivate', '--jq', '.isPrivate'], repo);
  return r.ok && r.out === 'true';
}

/** Whether the commits in `range` hold a secret. Pushed history also holds what a later commit took out again. */
export function holdsSecret(git: Git, dir: string, range: string[]): boolean {
  const log = (...args: string[]) => git(dir, ['log', '-m', '--no-color', '--no-ext-diff', '--no-textconv', '--text', ...args, ...range]).out; // --text: a file git calls binary can hold a key too
  const added = log('-p', '--format=').split('\n').filter((l) => l.startsWith('+') && !/^\+\+\+ ("?b\/|\/dev\/null)/.test(l)).map((l) => l.slice(1));
  const text = [log('-s', '--format=%B'), ...added].join('\n').replace(/\0/g, '').replace(/[\x01-\x08\x0b-\x1f\x7f\ufffd]+/g, '\n');
  return log('--name-only', '--format=').split('\n').some((f) => f && isSecretPath(f)) || redactKnown(text).count > 0 || gitleaksScan(text).length > 0;
}

/** Whether a push to a branch of the factory starts this workflow; in doubt, yes. */
export function runsOnBranch(workflow: string, branch = 'proofmill/task-1'): boolean {
  const on = workflow.replace(/^\s*#.*$/gm, '').split(/^jobs:/m)[0];
  if (!/\bpush\b/.test(on)) return false;
  const only = /^\s+(branches|tags):/m.test(on);
  return !only || on.includes(branch) || /^\s+branches-ignore:/m.test(on) || /^\s+branches:[^\n]*\*|^\s+-\s*['"]?[^\n]*\*/m.test(on);
}

/** Commits under the work that GitHub lacks, by what is known here; they hold the branch back until they are pushed. */
export const unsent = (repo: string, base: string): number => makeGit(ensureNoPushHooks(repo))(repo, ['rev-list', base, '--not', '--remotes=origin']).out.split('\n').filter(Boolean).length;

export interface Send {
  repo: string;
  branch: string;
  commit: string;
  /** The commit the work began on: what lies under it is not the factory's to publish. */
  base: string;
  /** The owner said yes to sending what stands in the way of doubt. */
  approved?: boolean;
  /** Injected for tests: whether origin is private. */
  known?: () => boolean;
}

/** What origin has right now, apart from the owner's own tracking branches: those also keep what was deleted there. */
const THERE = 'refs/proofmill/origin';

/** Sends one branch under its own name; returns why it did not go, or undefined. Never forced. */
export function sendBranch(o: Send): string | undefined {
  const git = makeGit(ensureNoPushHooks(o.repo));
  const trouble = originTrouble(git, o.repo);
  if (trouble) return trouble;
  if (!o.approved && !(o.known ?? (() => isPrivate(o.repo)))()) return 'GitHub does not say that this repository is private; unfinished work is not shown to others';
  const f = ownGit(o.repo, ['fetch', '--quiet', '--no-tags', '--prune', '--refmap=', 'origin', `+refs/heads/*:${THERE}/*`], 60_000);
  if (!f.ok) return `origin cannot be read: ${f.err.split('\n')[0]}`;
  const under = git(o.repo, ['rev-list', o.base, '--not', `--glob=${THERE}/*`]).out.trim();
  if (under && !o.approved) return `the work stands on ${under.split('\n').length} commit(s) of yours that are not on GitHub and would go out with it; push them first`;
  if (!o.approved) {
    const flows = git(o.repo, ['ls-tree', '--name-only', o.commit, '.github/workflows/']).out.split('\n').filter((w) => /\.ya?ml$/.test(w));
    const live = flows.filter((w) => { const text = git(o.repo, ['show', `${o.commit}:${w}`]).out; return /deploy|publish|release/i.test(text) && runsOnBranch(text, o.branch); });
    if (live.length) return `a push of this branch may go live by itself (${live.join(', ')})`;
  }
  if (holdsSecret(git, o.repo, [o.commit, '--not', `--glob=${THERE}/*`])) return 'a commit of this work looks like it holds a secret, even if a later one removes it';
  const p = ownGit(o.repo, ['push', '--quiet', '--no-follow-tags', 'origin', `${o.commit}:refs/heads/${o.branch}`], 120_000);
  return p.ok ? undefined : `origin refused the push: ${p.err.split('\n').find((l) => /reject|error|denied|fatal/i.test(l)) ?? p.err.split('\n')[0]}`;
}

/**
 * proofmill github: a private repository for a project that has none, with its main branch in it. Without
 * `approved` it only says what would happen. There is no way to make it public from here.
 */
export function openRepo(o: { repo: string; into: string; name?: string; approved?: boolean; gh?: Gh }): { ok: boolean; lines: string[] } {
  const gh = o.gh ?? ownGh;
  const git = makeGit(ensureNoPushHooks(o.repo));
  const no = (...lines: string[]) => ({ ok: false, lines });
  const name = o.name ?? (path.basename(o.repo).normalize('NFKD').replace(/ı/g, 'i').replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'app');
  if (!/^[\w][\w.-]{0,99}$/.test(name)) throw new TaskError('--name: letters without accents, digits, "-", "_" and "."');
  const trouble = originTrouble(git, o.repo);
  if (trouble && trouble !== NO_ORIGIN) return no(trouble);
  const main = `refs/heads/${o.into}`;
  if (!trouble) {
    const there = ownGit(o.repo, ['ls-remote', '--heads', 'origin']);
    if (!there.ok) return no(`origin cannot be read: ${there.err.split('\n')[0]}`);
    if (there.out) return isPrivate(o.repo, gh) ? { ok: true, lines: ['this project already has a private GitHub repository; nothing was changed'] } : no('origin already holds a project, and GitHub does not say that it is private; nothing was changed');
  }
  // The very commit that was looked at is the one that goes out, whatever moves meanwhile.
  const tip = git(o.repo, ['rev-parse', '--verify', `${main}^{commit}`]).out.trim();
  if (holdsSecret(git, o.repo, [tip])) return no('the history of this project looks like it holds a secret; nothing is sent');
  if (!o.approved) return no(trouble ? `would open the PRIVATE repository "${name}" on GitHub and send ${o.into} there` : `would send ${o.into} to the empty repository at origin`, 'after the owner\'s yes, run it again with --approved');
  if (trouble) {
    const made = gh(['repo', 'create', name, '--private', '--source', '.', '--remote', 'origin'], o.repo);
    if (!made.ok) return no(`GitHub did not open it: ${made.err.split('\n')[0]}`);
  }
  if (!isPrivate(o.repo, gh)) return no('GitHub does not say that this repository is private; nothing was sent');
  const p = ownGit(o.repo, ['push', '--quiet', '--no-follow-tags', 'origin', `${tip}:${main}`]);
  return p.ok ? { ok: true, lines: [`private repository ready, ${o.into} is in it: ${ownGit(o.repo, ['remote', 'get-url', 'origin']).out}`] } : no(`the repository is open but the push failed; run it again: ${p.err.split('\n')[0]}`);
}
