// `proofmill deliver`: puts finished work where the agreement says it goes, without waiting for the
// owner. The choice is one line in docs/proofmill/agreement.md, read from the main branch before the
// work is on it, so the work cannot choose for itself:
//   Delivery: branch   leave it on its branch, on this computer
//   Delivery: github   send its branch to GitHub; the main branch does not change
//   Delivery: merge    join it to the main branch on this computer
//   Delivery: push     join it, then push the main branch (without a GitHub repository: merge)
// Without a line it is "github" when the project's repository is private, else "branch".
// No model decides anything here. The joined commit passes every check again before a branch moves,
// and whatever does not fit is left as it was, with the reason.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { baselineOf, compareOtherGate, compareToBaseline } from '../gates/baseline.ts';
import { loadGates, runGate, type Gate, type GateResult } from '../gates/gates.ts';
import { TEST_FILE } from '../review/scans.ts';
import type { Risk, Store } from '../store/db.ts';
import { ensureNoPushHooks, linkNodeModules, openTaskWorktree, removeWorktree, resolveCommit, scanTrackedSecrets } from '../worktree/worktree.ts';
import { holdsSecret, isPrivate, NO_ORIGIN, originTrouble, ownGit, sendBranch } from './github.ts';
import { passedNames, readIf, rulesIn, rulesWithoutTest } from './rules.ts';
import { makeGit, publishBranch, type Git } from './task-run.ts';
import { assertAllowedProject } from './task.ts';
import { TaskError } from './task-types.ts';
import { papersOf } from '../papers.ts';

export const AGREEMENT_FILE = papersOf('agreement')[0];
export type Delivery = 'dal' | 'github' | 'birlestir' | 'gonder';
const WORDS: Record<string, Delivery> = { dal: 'dal', branch: 'dal', github: 'github', birlestir: 'birlestir', 'birleştir': 'birlestir', merge: 'birlestir', gonder: 'gonder', 'gönder': 'gonder', push: 'gonder' };

/** The one line of the agreement; undefined when there is none, or only the empty form. */
export function deliveryIn(text: string): Delivery | undefined {
  const lines = [...text.matchAll(/^(?:[-*]\s*)?(?:Teslim|Delivery):[ \t]*(.*?)[ \t]*\r?$/gim)].map((m) => m[1]).filter(Boolean);
  if (!lines.length) return undefined;
  const all = new Set(lines.map((l) => WORDS[l.toLowerCase()]));
  const [one] = all;
  if (all.size !== 1 || !one) throw new TaskError(`${AGREEMENT_FILE}: "Delivery:" must be one of branch, github, merge, push`);
  return one;
}

const agreementAt = (git: ReturnType<typeof makeGit>, repo: string, at: string): string => papersOf('agreement').map((f) => git(repo, ['show', `${at}:${f}`], [0, 128]).out).find(Boolean) ?? '';

/** Where finished work of this project goes, as its main branch says. */
export function deliveryOf(repo: string, known: () => boolean = () => isPrivate(repo)): Delivery {
  const git = makeGit(ensureNoPushHooks(repo));
  const said = deliveryIn(agreementAt(git, repo, `refs/heads/${mainBranch(git, repo)}`));
  return said ?? (known() ? 'github' : 'dal');
}

/** Files that often mean a push to the main branch goes live by itself. */
export function deployHints(dir: string, files: string[]): string[] {
  return files.filter((f) => /^(vercel\.json|netlify\.toml|render\.ya?ml|fly\.toml|railway\.(json|toml)|wrangler\.(toml|jsonc?)|firebase\.json|Procfile)$/.test(f) || (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(f) && /deploy|publish|release/i.test(readIf(dir, f))));
}

export interface DeliverOptions {
  repo: string;
  store: Store;
  kind: 'task' | 'ekip';
  id: number;
  /** The owner said yes to pushing this high-risk work. */
  approved?: boolean;
  /** The commit a night began on. Everything between it and this work was joined and checked by that night. */
  from?: string;
  /** Injected for tests: whether origin is private. */
  known?: () => boolean;
  gates?: Gate[];
  say?: (line: string) => void;
}

export interface Delivered {
  /** Where the work is now. */
  at: Delivery;
  ok: boolean;
  /** Why it is not where the agreement wants it, or what to know about it. */
  notes: string[];
  commit?: string;
  into?: string;
}

/** The project's main branch: what the remote calls it, else main, else master. */
export function mainBranch(git: Git, repo: string): string {
  const has = (b: string) => git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], [0, 1]).status === 0;
  const remote = git(repo, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], [0, 1, 128]).out.trim().replace('refs/remotes/origin/', '');
  const found = [remote, 'main', 'master'].find((b) => b && has(b));
  if (!found) throw new TaskError('no main branch here (main or master)');
  return found;
}

/** Hands the work over; what may not be joined on GitHub is still sent there on its own branch, so it is not lost. */
export function deliver(o: DeliverOptions): Delivered {
  const r = handOver(o);
  const passed = o.store.verified(o.kind, o.id);
  if (r.ok || !passed || deliveryOf(o.repo, o.known) !== 'gonder') return r;
  const branch = `proofmill/${o.kind}-${o.id}`;
  if (makeGit(ensureNoPushHooks(o.repo))(o.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], [0, 1]).out.trim() !== passed.commit) return r;
  const why = sendBranch({ repo: o.repo, branch, commit: passed.commit, base: o.from ?? passed.base, approved: o.approved, known: o.known });
  return { ...r, notes: [...r.notes, why ? `not on GitHub either: ${why}` : `a copy is on GitHub, on the branch ${branch}`] };
}

function handOver(o: DeliverOptions): Delivered {
  assertAllowedProject(o.repo);
  const say = o.say ?? (() => {});
  const { repo } = o;
  const git = makeGit(ensureNoPushHooks(repo));
  const branch = `proofmill/${o.kind}-${o.id}`;
  const stay = (...notes: string[]): Delivered => ({ at: 'dal', ok: false, notes });

  const passed = o.store.verified(o.kind, o.id);
  if (!passed) return stay(`${o.kind} ${o.id} did not pass (or is older than this command); only verified work is delivered`);
  const into = mainBranch(git, repo);
  const agreement = (at: string) => agreementAt(git, repo, at);
  const said = deliveryOf(repo, o.known);
  // Without a repository there is nowhere to push; joining it here is as far as it can go.
  const alone = said === 'gonder' && originTrouble(git, repo) === NO_ORIGIN;
  const want = alone ? 'birlestir' : said;
  const tip = git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], [0, 1]).out.trim();
  if (tip !== passed.commit) return stay(`${branch} is not at the commit that passed (${passed.commit.slice(0, 8)}); the change after it was never checked`);
  if (want === 'dal') return { at: 'dal', ok: true, notes: [deliveryIn(agreement(`refs/heads/${into}`)) ? `the agreement leaves the work on ${branch}` : `the work stays on ${branch}, on this computer: ${AGREEMENT_FILE} does not say where it goes, and there is no private GitHub repository`], commit: passed.commit };
  const from = o.from && git(repo, ['merge-base', '--is-ancestor', o.from, passed.commit], [0, 1, 128]).status === 0 ? o.from : passed.base;
  if (want === 'github') {
    say(`${branch} is being pushed to GitHub`);
    const why = sendBranch({ repo, branch, commit: passed.commit, base: from, approved: o.approved, known: o.known });
    return why ? stay(why) : { at: 'github', ok: true, notes: [], commit: passed.commit, into: branch };
  }
  if (want === 'gonder' && passed.risk === 'high' && !o.approved) return stay('high risk (sign-in, payments, deleting data): this is never pushed without the owner; after their yes, run it again with --approved');

  const start = resolveCommit(repo, `refs/heads/${into}`);
  let base = start;
  if (want === 'gonder') {
    const trouble = originTrouble(git, repo);
    if (trouble) return stay(trouble);
    const f = ownGit(repo, ['fetch', '--quiet', 'origin', `+refs/heads/${into}:refs/remotes/origin/${into}`]);
    if (!f.ok) return stay(`cannot read ${into} from origin: ${f.err.split('\n')[0]}`);
    const there = resolveCommit(repo, `refs/remotes/origin/${into}`);
    // Commits only this computer has are the owner's: pushing would publish them as well.
    const own = git(repo, ['rev-list', `${there}..${start}`]).out.trim();
    if (own) return stay(`${into} here has ${own.split('\n').length} commit(s) that are not on origin; push or move them first`);
    // The work may stand on commits that main does not show, such as another branch.
    const under = git(repo, ['rev-list', from, `^${there}`]).out.trim();
    if (under && !o.approved) return stay(`the work stands on ${under.split('\n').length} commit(s) that are not on origin and would go out with it; after the owner's yes, run it again with --approved`);
    if (deliveryIn(agreement(there)) !== want) return stay(`the agreement on origin does not say "push"`);
    base = there;
  }

  const here = git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], [0, 1]).out.trim() === into;
  if (here && git(repo, ['status', '--porcelain', '--untracked-files=no']).out.trim()) return stay(`${into} is checked out with changes that are not committed`);
  if (!here && git(repo, ['worktree', 'list', '--porcelain']).out.split(/\r?\n/).includes(`branch refs/heads/${into}`)) return stay(`${into} is checked out in another folder`);

  const wt = openTaskWorktree(repo, { name: `deliver-${o.kind}-${o.id}-${Date.now().toString(36)}`, base });
  try {
    linkNodeModules(wt);
    const gates = () => o.gates ?? loadGates(wt.dir);
    if (!gates().some((g) => g.kind === 'test')) return stay(`${into} has no test command, so the joined work cannot be checked`);
    say(`${into} is being measured`);
    const wanted = gates();
    const before = new Map<string, GateResult>(wanted.map((g) => [g.name, runGate(wt.dir, g)]));
    git(wt.dir, ['reset', '--hard', '-q', base]);
    if (git(wt.dir, ['merge', '-q', '-m', `proofmill: ${o.kind} ${o.id}`, passed.commit], [0, 1]).status !== 0) {
      const open = git(wt.dir, ['diff', '--name-only', '--diff-filter=U']).out.trim().split('\n').join(', ');
      return stay(`${into} changed meanwhile and does not fit: ${open || 'merge refused'}`);
    }
    const joined = git(wt.dir, ['rev-parse', 'HEAD']).out.trim();
    for (const part of [base, passed.commit]) if (git(wt.dir, ['merge-base', '--is-ancestor', part, joined], [0, 1]).status !== 0) return stay('git did not join the two histories (merge settings?)');
    const notes: string[] = alone ? [`only on this computer: ${NO_ORIGIN} "${repo}"`] : [];
    if (joined === base) {
      if (joined !== start && !moveMain(git, repo, into, start, joined)) notes.push(`${into} on this computer is behind origin: git pull`);
      return { at: want, ok: true, notes: [`${into} already holds this work`, ...notes], commit: joined, into };
    }
    if (deliveryIn(agreement(joined)) !== said) return stay('the work itself changes the delivery line of the agreement');

    say('the merged result is being tested');
    const after = new Map<string, GateResult>();
    for (const g of gates()) {
      const r = runGate(wt.dir, g);
      after.set(g.name, r);
      const was = before.get(g.name);
      const v = g.kind === 'test' && was ? compareToBaseline(baselineOf(was), r) : compareOtherGate(was, r);
      if (v.blocking) return stay(`breaks together with what is on ${into}: ${g.name}: ${v.reason}`);
      // Red before, red now: fine for a branch here, not for one that others get.
      if (want === 'gonder' && !r.ok) return stay(`${g.name} fails on ${into}, also without this work; nothing red is pushed`);
    }
    const lost = wanted.filter((w) => !gates().some((g) => g.name === w.name && g.kind === w.kind)).map((w) => w.name);
    if (lost.length) return stay(`the work removes a check: ${lost.join(', ')}`);
    // A check may write into the folder; what goes out is the commit, and the scans read that.
    git(wt.dir, ['reset', '--hard', '-q', joined]);
    const files = git(wt.dir, ['ls-files']).out.split('\n').filter(Boolean);
    if (want === 'gonder') {
      const bare = rulesWithoutTest(rulesIn(wt.dir), passedNames(wt.dir, gates(), after, files.filter((f) => TEST_FILE.test(f))));
      if (bare.length) return stay(`rules of the plan without a passing test: ${bare.map((r) => r.id).join(', ')}`);
      const hits = scanTrackedSecrets(wt.dir);
      if (hits.length) return stay(`looks like a secret: ${hits.map((h) => h.file).join(', ')}`);
      if (holdsSecret(git, wt.dir, [`${base}..${joined}`])) return stay('a commit of this work looks like it holds a secret, even if a later one removes it');
    }

    if (want === 'gonder') {
      const live = deployHints(wt.dir, files);
      say(`${into} is being pushed`);
      // Never forced: if origin moved since the fetch, git refuses and nothing has changed anywhere.
      const p = ownGit(wt.dir, ['push', '--quiet', '--no-follow-tags', 'origin', `${joined}:refs/heads/${into}`]);
      if (!p.ok) return stay(`origin refused the push: ${p.err.split('\n').find((l) => /reject|error|denied|fatal/i.test(l)) ?? p.err.split('\n')[0]}`);
      if (live.length) notes.push(`this push may go live by itself (${live.join(', ')}); look at the running app`);
    }
    if (resolveCommit(repo, `refs/heads/${into}`) !== start || !moveMain(git, repo, into, start, joined)) {
      const why = `${into} on this computer changed or could not be moved; it was left alone`;
      return want === 'gonder' ? { at: 'gonder', ok: true, notes: [...notes, `${why}: git pull`], commit: joined, into } : stay(why);
    }
    return { at: want, ok: true, notes, commit: joined, into };
  } finally {
    removeWorktree(wt);
  }
}

/** Forward only: a checked-out branch moves together with its files, and git refuses to overwrite any. */
function moveMain(git: Git, repo: string, into: string, start: string, joined: string): boolean {
  const here = git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], [0, 1]).out.trim() === into; // now, not when the checks began
  if (!here) return publishBranch(git, repo, into, joined, start);
  if (existsSync(path.join(repo, '.git', 'index.lock'))) return false;
  return git(repo, ['merge', '--ff-only', '--no-overwrite-ignore', '-q', joined], [0, 1, 2, 128]).status === 0;
}
