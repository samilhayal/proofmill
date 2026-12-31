// How the task engine reaches models: pick a worker for a policy role, then call it through the
// gated door. The engine depends only on this interface, so every protocol runs in tests with
// scripted workers and no model is called.

import { spawnSync } from 'node:child_process';
import { defaultAgents, getAgent } from '../agents/registry.ts';
import type { AgentAdapter } from '../agents/types.ts';
import { withReadWorktree } from '../worktree/worktree.ts';
import { openLedger, readCodexLimits, usedNow, type Ledger, type LimitReading } from '../store/ledger.ts';
import type { AgentCall, AgentResult } from '../agents/types.ts';
import { balance, checkPolicy, full, opensAgain, PolicyError, resolveRole, tight, type Policy, type Rung } from '../router/policy.ts';
import { refusedAfter, stronger } from '../router/limits.ts';
import { checkDailyCap } from '../router/budget.ts';
import { settingsFor, type Settings } from '../setup/settings.ts';
import { preflight, type Preflight } from '../agents/preflight.ts';
import type { SpendKind, Store } from '../store/db.ts';
import { gatedCall } from './call.ts';

const ASK_AGAIN_MS = 5 * 60_000;
/** An account that refused without saying for how long is left alone for this time. */
const UNKNOWN_LIMIT_MS = 3600_000;
/** Accounts that answered with a model the owner does not allow: not asked again while this program runs. */
const swapped = new Set<string>();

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
  /** One step up for the same job, inside what the owner allows; undefined when there is none. */
  stronger?(w: Worker): Worker | undefined;
  /** Records whether the first go of a producer passed the checks, so a job a light choice keeps failing starts higher. */
  tried?(w: Worker, ok: boolean): void;
  /** When the first account that is full now has room again (ms); undefined when nothing waits for that. */
  opensAt?(): number | undefined;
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

export function policyDispatcher(store: Store, given: Policy, agents: AgentAdapter[], ledger: Ledger = openLedger(), own: Partial<Pick<Settings, 'caps' | 'usage' | 'answers'>> = {}, probe: (a: AgentAdapter) => Promise<Preflight> = preflight): Dispatcher {
  const checked = new Map<string, Preflight>();
  // Some limits count one model, not the account: Opus can be used up while Sonnet still answers.
  // Until when, so a long unattended run comes back to it.
  const usedUp = new Map<string, number>();
  const familyOf = (agentId: string, model: string) => getAgent(agentId, agents).familyOf(model);
  const broken = (agentId: string, model: string) => swapped.has(`${agentId} ${model}`) || (usedUp.get(`${agentId} ${model}`) ?? 0) > Date.now() || full(limits(agentId)) || checked.get(agentId)?.ok === false || !checkDailyCap(ledger, agentId, own.caps?.[agentId]).ok;
  const asked = new Map<string, { at: number; l: LimitReading | undefined }>();
  // What each account says about itself: codex in its session logs, agy when asked, claude after every call.
  const limits = (agentId: string): LimitReading | undefined => {
    const a = agents.find((x) => x.id === agentId);
    if (a?.fixedEnv.CODEX_HOME) return readCodexLimits(agentId, a.fixedEnv.CODEX_HOME);
    if (!a?.remaining) return ledger.limits(agentId);
    const known = asked.get(agentId);
    if (known && Date.now() - known.at < ASK_AGAIN_MS) return known.l;
    let l: LimitReading | undefined;
    try {
      const r = a.remaining();
      if (r) ledger.noteLimits(agentId, r); // for `panel`, which must not start a program every few seconds
    } catch {
      /* not readable now: what was read last still counts until its window opens */
    }
    l = ledger.limits(agentId);
    asked.set(agentId, { at: Date.now(), l });
    return l;
  };
  const accountsOf = (r: Rung) => (r.agent.startsWith('pool:') ? given.pools[r.agent.slice(5)].accounts : [r.agent]);
  const policy = (() => {
    const p = own.usage ? balance(given, ledger, own.usage, familyOf) : given;
    const roles = Object.entries(p.roles).map(([name, role]) => {
      let use = role.use;
      // Equally good: whoever is nearly used up goes behind the others.
      if (role.share) use = [...use.filter((r) => !accountsOf(r).every((a) => tight(limits(a)))), ...use.filter((r) => accountsOf(r).every((a) => tight(limits(a))))];
      // A first choice that keeps failing this job goes behind its next step up.
      const up = use.findIndex((r, i) => i > 0 && r.agent === use[0].agent && stronger(r, use[0]));
      if (up > 0 && use[up].effort !== 'high' && ledger.oftenStuck(name, use[0].model, use[0].effort)) use = [use[up], ...use.filter((_, i) => i !== up)];
      return [name, { ...role, use }] as const;
    });
    return { ...p, roles: Object.fromEntries(roles) };
  })();
  return {
    pick(role, opts = {}) {
      const r = resolveRole(policy, store, role, { avoidFamily: opts.avoidFamily, notModel: opts.notModel, attempt: opts.attempt, taskId: opts.taskId, stepKey: opts.stepKey, familyOf, broken, usage: ledger, limits });
      return { role, rung: r.rung, agentId: r.agentId, model: r.model, effort: r.effort, family: familyOf(r.agentId, r.model), ...(r.sameFamily ? { sameFamily: true } : {}), why: r.why };
    },
    stronger(w) {
      const use = policy.roles[w.role]?.use ?? [];
      const at = use.findIndex((r) => stronger(r, w) && accountsOf(r).some((a) => familyOf(a, r.model) === w.family && !broken(a, r.model)));
      if (at < 0) return undefined;
      const [r, ids] = [use[at], accountsOf(use[at]).filter((a) => familyOf(a, use[at].model) === w.family && !broken(a, use[at].model))];
      // The same account goes on with what it has read, unless it is nearly used up and another one is not.
      const next = ids.includes(w.agentId) && !tight(limits(w.agentId)) ? w.agentId : [...ids].sort((a, b) => (usedNow(limits(a)?.primary) ?? 0) - (usedNow(limits(b)?.primary) ?? 0))[0];
      return { role: w.role, rung: at, agentId: next, model: r.model, effort: r.effort, family: w.family, why: `one step up: ${w.model}${w.effort ? ` ${w.effort}` : ''} did not pass the checks` };
    },
    tried: (w, ok) => ledger.noteTry(w.role, w.model, w.effort, ok),
    opensAt() {
      const now = Date.now();
      const at = [...usedUp.values()];
      const ids = new Set(Object.values(policy.roles).flatMap((r) => r.use.flatMap(accountsOf)));
      for (const id of ids) {
        const l = limits(id);
        const opens = opensAgain(l);
        if (opens) at.push(opens);
        if (!checkDailyCap(ledger, id, own.caps?.[id]).ok) at.push(new Date().setHours(24, 0, 5, 0));
      }
      const later = at.filter((x) => x > now);
      return later.length ? Math.min(...later) : undefined;
    },
    async check(w) {
      const known = checked.get(w.agentId) ?? (await probe(getAgent(w.agentId, agents)));
      checked.set(w.agentId, known);
      return known;
    },
    canResume: (w) => getAgent(w.agentId, agents).canResume === true,
    async call(w, call, site) {
      if (swapped.has(`${w.agentId} ${w.model}`)) return { ok: false, reason: `${w.agentId} · ${w.model} answered with a model the owner does not allow; not asked again` };
      const adapter = getAgent(w.agentId, agents);
      const go = (cwd: string, disposable: boolean) =>
        gatedCall({ store, ledger, cap: own.caps?.[adapter.id], refused: (ran) => refusedAfter(own.answers ?? {}, { model: w.model, effort: w.effort, ...(policy.roles[w.role]?.use.some((r) => r.allowed && r.model === w.model) ? { allowed: true as const } : {}) }, ran), runId: site.runId, taskId: site.taskId, stepKey: site.stepKey, kind: site.kind }, adapter, {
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
      if (g.result.notAllowed) swapped.add(`${w.agentId} ${w.model}`);
      if (g.result.rateLimited) {
        asked.delete(w.agentId);
        usedUp.set(`${w.agentId} ${w.model}`, opensAgain(limits(w.agentId)) ?? Date.now() + UNKNOWN_LIMIT_MS);
      }
      if (!g.result.ok) return { ok: false, reason: g.result.error ?? 'call failed', result: g.result };
      if (g.result.readOnlyViolation?.length) return { ok: false, reason: `read-only violation: ${g.result.readOnlyViolation.join(', ')}`, result: g.result };
      return { ok: true, result: g.result };
    },
  };
}
