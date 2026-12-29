// How the task engine reaches models: pick a worker for a policy role, then call it through the
// gated door. The engine depends only on this interface, so every protocol runs in tests with
// scripted workers and no model is called.

import { spawnSync } from 'node:child_process';
import { defaultAgents, getAgent } from '../agents/registry.ts';
import type { AgentAdapter } from '../agents/types.ts';
import { withReadWorktree } from '../worktree/worktree.ts';
import { openLedger, readCodexLimits, type Ledger } from '../store/ledger.ts';
import type { AgentCall, AgentResult } from '../agents/types.ts';
import { balance, checkPolicy, PolicyError, resolveRole, type Policy } from '../router/policy.ts';
import { checkDailyCap } from '../router/budget.ts';
import { settingsFor, type Settings } from '../setup/settings.ts';
import { preflight, type Preflight } from '../agents/preflight.ts';
import type { SpendKind, Store } from '../store/db.ts';
import { gatedCall } from './call.ts';

export interface Worker {
  role: string;
  /** Index of the policy rung this worker came from (fallback continues after it). */
  rung?: number;
  agentId: string;
  model: string;
  effort?: string;
  family: string;
  /** The only family here checks its own work (one-family setup). */
  sameFamily?: boolean;
  why: string;
}

export interface CallSite {
  runId: number;
  /** Absent for calls outside a task (review command, idea, research, plan check, look). */
  taskId?: number;
  stepKey: string;
  kind: SpendKind;
}

export type WorkerCall = Omit<AgentCall, 'model' | 'effort'>;

export type DispatchResult = { ok: true; result: AgentResult } | { ok: false; reason: string; result?: AgentResult };

export interface Dispatcher {
  /** attempt > 0 moves down the role's rungs; the policy allows it only after recorded failures of stepKey. */
  pick(role: string, opts?: { avoidFamily?: string | string[]; notModel?: string; attempt?: number; taskId?: number; stepKey?: string }): Worker;
  call(w: Worker, call: WorkerCall, site: CallSite): Promise<DispatchResult>;
  /**
   * Free check that the worker's account can run a command and write a file. After a failure pick()
   * leaves that account out. Scripted dispatchers in tests do without it.
   */
  check?(w: Worker): Promise<Preflight>;
  /** Whether a later call of this worker can continue an earlier session. */
  canResume?(w: Worker): boolean;
}

/**
 * Who argues with the first judge about a plan, tests or code. Never the author's family; a third family
 * if there is one, else another model of the judge's. Undefined when this machine has no such model.
 */
export function secondEye(d: Dispatcher, author: string, first: Worker, role = 'second_eye'): Worker | undefined {
  // A required second look (security) goes to the same model in a fresh session rather than not at all.
  const tries = [{ avoidFamily: [author, first.family], notModel: first.model }, { avoidFamily: author, notModel: first.model }, ...(role === 'second_eye' ? [] : [{ avoidFamily: author }])];
  for (const opts of tries) {
    try {
      const w = d.pick(role, opts);
      if (w.family !== author || w.sameFamily) return w;
    } catch (e) {
      if (!(e instanceof PolicyError)) throw e;
    }
  }
  return undefined;
}

/**
 * A read call to a CLI that does not enforce read-only (agy) runs in a throwaway worktree at the
 * committed state of `cwd`, so a stray write can never reach the task tree. The task tree must be
 * clean then: the copy has to show the worker exactly what the engine will judge.
 */
async function inReadCopy<T>(cwd: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const git = (args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  const dirty = git(['status', '--porcelain', '--untracked-files=all']);
  if (dirty.status !== 0 || dirty.stdout.trim()) throw new Error('read call needs a clean, committed task tree');
  const head = git(['rev-parse', 'HEAD']).stdout.trim();
  // The copy shares the repository's git data. Refs, HEAD and the index of the task tree must be
  // exactly as before the call; anything else means the worker reached outside its copy.
  const state = () => {
    const parts = [['for-each-ref', '--format=%(refname) %(objectname)'], ['rev-parse', 'HEAD'], ['status', '--porcelain', '--untracked-files=all'], ['stash', 'list']].map((a) => git(a));
    if (parts.some((p) => p.status !== 0)) throw new Error('could not read the task repository state around a read call');
    // The engine's own bookmarks may move meanwhile: another part of a team reached its next stage.
    return parts.map((p) => p.stdout.replace(/^refs\/proofmill\/.*\n/gm, '')).join('\n--\n');
  };
  const before = state();
  const out = await withReadWorktree(cwd, head, (wt) => fn(wt.dir));
  if (state() !== before) throw new Error('read call changed the task repository (refs, HEAD or files) outside its throwaway copy');
  return out;
}

/** The dispatcher of real runs: roles, daily caps and usage shares from the owner's settings and the project's own choice of models. */
export function ownDispatcher(store: Store, repo?: string): Dispatcher {
  const s = settingsFor(repo);
  return policyDispatcher(store, checkPolicy(s.policy), defaultAgents(s.accounts), openLedger(), s);
}

export function policyDispatcher(store: Store, given: Policy, agents: AgentAdapter[], ledger: Ledger = openLedger(), own: Partial<Pick<Settings, 'caps' | 'usage'>> = {}, probe: (a: AgentAdapter) => Promise<Preflight> = preflight): Dispatcher {
  const checked = new Map<string, Preflight>();
  // Some limits count one model, not the account: Opus can be used up while Sonnet still answers.
  const usedUp = new Set<string>();
  const familyOf = (agentId: string, model: string) => getAgent(agentId, agents).familyOf(model);
  const broken = (agentId: string, model: string) => usedUp.has(`${agentId} ${model}`) || checked.get(agentId)?.ok === false || !checkDailyCap(ledger, agentId, own.caps?.[agentId]).ok;
  const policy = own.usage ? balance(given, ledger, own.usage, familyOf) : given;
  // Real limit readings for codex accounts, from each account's own session logs.
  const limits = (agentId: string) => {
    const home = agents.find((a) => a.id === agentId)?.fixedEnv.CODEX_HOME;
    return home ? readCodexLimits(agentId, home) : undefined;
  };
  return {
    pick(role, opts = {}) {
      const r = resolveRole(policy, store, role, { avoidFamily: opts.avoidFamily, notModel: opts.notModel, attempt: opts.attempt, taskId: opts.taskId, stepKey: opts.stepKey, familyOf, broken, usage: ledger, limits });
      return { role, rung: r.rung, agentId: r.agentId, model: r.model, effort: r.effort, family: familyOf(r.agentId, r.model), ...(r.sameFamily ? { sameFamily: true } : {}), why: r.why };
    },
    async check(w) {
      const known = checked.get(w.agentId) ?? (await probe(getAgent(w.agentId, agents)));
      checked.set(w.agentId, known);
      return known;
    },
    canResume: (w) => getAgent(w.agentId, agents).canResume === true,
    async call(w, call, site) {
      const adapter = getAgent(w.agentId, agents);
      const go = (cwd: string, disposable: boolean) =>
        gatedCall({ store, ledger, cap: own.caps?.[adapter.id], runId: site.runId, taskId: site.taskId, stepKey: site.stepKey, kind: site.kind }, adapter, {
          ...call,
          cwd,
          disposableCwd: disposable || call.disposableCwd,
          model: w.model,
          effort: w.effort,
        });
      let g;
      // A call that already runs in a throwaway folder (tool-free review, research) needs no copy.
      const copy = call.mode === 'read' && !call.disposableCwd && adapter.readOnlyEnforced === false;
      try {
        g = copy ? await inReadCopy(call.cwd, (dir) => go(dir, true)) : await go(call.cwd, false);
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
      if (g.status === 'refused') return { ok: false, reason: g.reason };
      if (g.result.rateLimited) usedUp.add(`${w.agentId} ${w.model}`);
      if (!g.result.ok) return { ok: false, reason: g.result.error ?? 'call failed', result: g.result };
      if (g.result.readOnlyViolation?.length) return { ok: false, reason: `read-only violation: ${g.result.readOnlyViolation.join(', ')}`, result: g.result };
      return { ok: true, result: g.result };
    },
  };
}
