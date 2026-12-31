// State and shared helpers of one task run. runTask (task.ts) creates it; each stage
// (src/engine/stages/) reads and updates it. A stage returns a final status to stop the task,
// or undefined to go on.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CALL_TIMEOUT_MS, PROJECT_LIMIT, TALK_UNTIL, TASK_TOKEN_CAP } from '../router/budget.ts';
import { buildRepoMap } from '../context/repomap.ts';
import { compareOtherGate, compareToBaseline, type Baseline } from '../gates/baseline.ts';
import { checkNewDependencies } from '../gates/deps.ts';
import { hygiene } from '../gates/hygiene.ts';
import { COMPUTER } from '../gates/fault.ts';
import { runGate, type Gate, type GateResult } from '../gates/gates.ts';
import { changedFiles, TEST_FILE } from '../review/scans.ts';
import type { Risk, Store, TaskStatus } from '../store/db.ts';
import { redactSecrets } from '../security/redact.ts';
import { createLock, scanForBypass, verifyLock, type TestLock } from '../tests/lock.ts';
import { failureExcerpt } from '../tools/output.ts';
import { linkNodeModules, withReadWorktree, type Worktree } from '../worktree/worktree.ts';
import type { Proven, Stage } from './checkpoint.ts';
import { NOT_HANDED_BACK } from './desk.ts';
import { paper } from '../papers.ts';
import { PLAN_FILE, type PlanRule } from './rules.ts';
import type { Dispatcher, Worker, WorkerCall } from './dispatch.ts';
import type { JsonSchema } from '../agents/types.ts';
import { highRiskFiles, riskOfChange, TaskError, type TaskOptions, type TaskReport } from './task-types.ts';

export type StageResult = TaskStatus | undefined;

export interface Checked {
  ok: boolean;
  failures: string[];
  asks: string[];
  tampered: string[];
  diff: string;
  test?: GateResult;
}

const RISK_ORDER: Risk[] = ['low', 'medium', 'high'];
const FORMAT_FAILURE = /answer is not JSON|^schema:/;
const DAILY_CAP = / daily (call|token) cap reached/;
const limitReached = (r: { reason: string; result?: { rateLimited: boolean } }) => r.result?.rateLimited === true || DAILY_CAP.test(r.reason) || r.reason.startsWith(PROJECT_LIMIT);

export const TAKEOVER = `Another worker started this and had to stop. Its unfinished changes are already in this
directory: look at them first, keep what is right and go on from there.`;

export function makeGit(hooksDir: string) {
  return (cwd: string, args: string[], okCodes = [0]) => {
    const r = spawnSync(
      'git',
      ['-c', 'core.quotePath=false', '-c', 'user.name=proofmill', '-c', 'user.email=proofmill@localhost', '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${hooksDir}`, ...args],
      { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 },
    );
    if (r.error || r.status === null || !okCodes.includes(r.status)) throw new TaskError(`git ${args[0]} failed: ${r.stderr || r.error?.message}`);
    return { out: r.stdout, status: r.status };
  };
}
export type Git = ReturnType<typeof makeGit>;

export class TaskRun {
  /** The request in here also holds the plan's rules once the task's copy is open. */
  o: TaskOptions;
  readonly store: Store;
  readonly dispatcher: Dispatcher;
  readonly taskId: number;
  readonly runId: number;
  report: TaskReport;
  readonly startRisk: Risk;
  risk: Risk;
  readonly timeoutMs: number;

  // Set once the worktree is open (runTask).
  wt!: Worktree;
  git!: Git;
  dir!: string;
  gates!: Gate[];
  testGate!: Gate;
  runner!: string;
  baseRuns = new Map<string, GateResult>();
  baseline!: Baseline;
  producer!: Worker;

  /** The last commit every check ran on; only this commit is ever delivered as verified. */
  head = '';
  // Filled by the tests-first stage.
  acceptance: string[] = [];
  minExecuted = 0;
  rootCause = '';
  /** Debug: names of the reproduction tests that failed on the broken code. */
  reproNames: string[] = [];
  /** Findings whose own proof test passed: probably not real, still undecided. */
  proofPassed = new Set<number>();
  /** Unproven findings the other reviewer says are not real, with the reason. */
  refuted = new Map<number, string>();
  testsCommit = '';
  lock!: TestLock;
  hidden: Record<string, string> = {};
  testSources: string[] = [];
  /** Hints for the blind reviewer (embedded values, leaks, scan hits). */
  signals: string[] = [];
  /** The plan's rules this task must meet. */
  rules: PlanRule[] = [];
  /** The project's shared words and decisions, as a prompt section. */
  decisions = '';
  /** Findings proven by a committed test and not fixed yet. */
  proven: Proven[] = [];
  /** Why the last model call could not happen, when that says nothing about the work. */
  cutBy?: string;

  constructor(o: TaskOptions, ids: { taskId: number; runId: number }, risk: Risk) {
    this.o = o;
    this.store = o.store;
    this.dispatcher = o.dispatcher;
    this.taskId = ids.taskId;
    this.runId = ids.runId;
    this.risk = risk;
    this.startRisk = risk;
    this.timeoutMs = CALL_TIMEOUT_MS[risk];
    this.report = { taskId: ids.taskId, runId: ids.runId, mode: o.mode, risk, status: 'running', steps: [], asks: [], findings: [] };
  }

  /** The producer's CLI session, continued by its next call instead of re-reading everything. */
  session?: string;
  /** The family that wrote this task's tests: it never takes over the code. */
  testFamily?: string;

  /**
   * A producer call. With an earlier session it sends only what is new (`next`); when that session
   * cannot be continued, or the CLI has none, it sends the full prompt.
   */
  async produceCall(stepKey: string, full: string, next?: string) {
    const base: WorkerCall = { prompt: full, cwd: this.dir, mode: 'write', timeoutMs: this.timeoutMs, allowCommands: [this.runner] };
    let r;
    if (next && this.session && this.dispatcher.canResume?.(this.producer)) {
      r = await this.call(this.producer, { ...base, prompt: next, resumeSession: this.session }, stepKey, 'produce');
      if (!r.ok && !r.result?.rateLimited && !r.result?.timedOut && !r.result?.notAllowed) {
        this.session = undefined;
        r = await this.call(this.producer, base, stepKey, 'produce');
      }
    } else r = await this.call(this.producer, base, stepKey, 'produce');
    // The limit of one account or model does not end the task: another one goes on in the same copy.
    if (!r.ok && limitReached(r)) {
      const from = this.producer;
      try {
        const next = await this.healthyProducer(this.testFamily);
        if (next.agentId !== from.agentId || next.model !== from.model) {
          this.producer = next;
          this.session = undefined;
          this.log(stepKey, true, `limit reached on ${from.agentId} · ${from.model}; ${next.agentId} · ${next.model} takes over`);
          r = await this.call(next, { ...base, prompt: `${full}\n\n${TAKEOVER}` }, stepKey, 'produce');
        }
      } catch (e) {
        this.log(stepKey, false, `nobody can take over: ${(e as Error).message}`);
      }
    }
    // What it wrote lies in this copy: it is not built on, and nobody goes on from it unasked.
    if (!r.ok && r.result?.notAllowed) this.ask(`${r.reason}; its work was stopped and stays on the branch unchecked. Start the part again with another model, or allow this one?`);
    if (r.result?.sessionId) this.session = r.result.sessionId;
    if (r.ok) this.noteDecisions(r.result.text);
    return r;
  }

  /** The same work, one step stronger, when the owner's table has such a step. */
  stepUp(step: string): void {
    const from = this.producer;
    const up = this.dispatcher.stronger?.(from);
    if (!up) return;
    if (up.model !== from.model || up.agentId !== from.agentId) this.session = undefined;
    this.producer = up;
    this.log(step, true, `${from.model}${from.effort ? ` ${from.effort}` : ''} did not pass; ${up.model}${up.effort ? ` ${up.effort}` : ''} goes on`);
  }

  /** Lines "DECISION: ... of a producer's report, for the parts that come later. */
  noteDecisions(text: string): void {
    const said = [...text.matchAll(/^\W*DECISION:\s*(.+)$/gm)].map((m) => redactSecrets(m[1]).text.replace(/[<>]/g, '').trim().slice(0, 200)).filter(Boolean);
    const all = [...new Set([...(this.report.decisions ?? []), ...said])].slice(0, 5);
    if (all.length) this.report.decisions = all;
  }

  /**
   * The producer, after a free check that its account can run a command and write a file. An account
   * that cannot is left out and the policy picks again; with none left the task ends before any
   * paid call.
   */
  async healthyProducer(avoidFamily?: string): Promise<Worker> {
    const d = this.dispatcher;
    const failed: string[] = [];
    for (;;) {
      let w;
      try {
        w = d.pick(`produce_${this.risk}`, { avoidFamily });
      } catch (e) {
        this.cutBy = (e as Error).message;
        throw new TaskError(failed.length ? `no account can work: ${failed.join('; ')} (${(e as Error).message})` : (e as Error).message);
      }
      const p = d.check ? await d.check(w) : { ok: true, reason: '' };
      if (p.ok) return w;
      this.log('preflight', false, `${w.agentId}: ${p.reason}`);
      if (failed.some((f) => f.startsWith(`${w.agentId}:`))) {
        this.cutBy = p.reason;
        throw new TaskError(`no account can work: ${failed.join('; ')}`);
      }
      failed.push(`${w.agentId}: ${p.reason}`);
    }
  }

  private scratch?: string;

  /**
   * A structured question answered from the prompt alone: no tools, an empty throwaway folder. A
   * reviewer allowed to explore read 20 times its packet (2026-12-28).
   */
  packetCall(prompt: string, schema: JsonSchema): WorkerCall {
    this.scratch ??= mkdtempSync(path.join(os.tmpdir(), 'proofmill-packet-'));
    return { prompt, cwd: this.scratch, disposableCwd: true, mode: 'read', toolFree: true, maxToolCalls: 2, schema, timeoutMs: this.timeoutMs };
  }

  cleanup(): void {
    try {
      if (this.scratch) rmSync(this.scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      /* an open handle on a temp folder must not cost the task its status and report */
    }
  }

  log(step: string, ok: boolean, note: string): void {
    this.report.steps.push({ step, ok, note });
  }

  ask(...qs: string[]): void {
    for (const q of qs) if (!this.report.asks.includes(q)) this.report.asks.push(q);
  }

  commit(msg: string): string {
    this.git(this.wt.dir, ['add', '-A']);
    if (this.git(this.wt.dir, ['diff', '--cached', '--quiet'], [0, 1]).status === 1) this.git(this.wt.dir, ['commit', '-q', '-m', msg]);
    return this.git(this.wt.dir, ['rev-parse', 'HEAD']).out.trim();
  }

  map(): string {
    return buildRepoMap({ cwd: this.dir, maxTokens: 3_000 }).text;
  }

  trackedTests(): string[] {
    return this.git(this.dir, ['ls-files']).out.split('\n').filter((f) => f && TEST_FILE.test(f));
  }

  /** Set by runTask: records that a stage is done, so a cut run goes on after it. */
  save: (stage: Stage) => void = () => {};

  /** Every test in the tree, and the plan and decisions the work is measured by: the producer may not change them. */
  lockTests(): TestLock {
    const papers = [PLAN_FILE, paper(this.dir, 'decisions')].filter((f) => existsSync(path.join(this.dir, f)));
    return createLock(this.dir, [...new Set([...this.acceptance, ...this.trackedTests(), ...papers])]);
  }

  readTest(rel: string): string {
    return readFileSync(path.join(this.dir, rel), 'utf8');
  }

  async call(w: Worker, c: WorkerCall, stepKey: string, kind: 'produce' | 'verify') {
    const r = await this.dispatcher.call(w, c, { runId: this.runId, taskId: this.taskId, stepKey, kind });
    if (!r.ok) this.log(stepKey, false, `${w.agentId}: ${r.reason}`);
    this.cutBy = !r.ok && (limitReached(r) || r.result?.timedOut || r.reason === NOT_HANDED_BACK) ? r.reason : undefined;
    return r;
  }

  otherFamily(role: string): Worker {
    const w = this.dispatcher.pick(role, { avoidFamily: this.producer.family });
    if (!this.mayCheck(w)) throw new TaskError(`${role}: no worker outside the producer's family (${this.producer.family})`);
    return w;
  }

  /** Nobody checks their own work, unless there is only one family on this machine. */
  mayCheck(w: Worker): boolean {
    if (w.family !== this.producer.family) return true;
    if (w.sameFamily) this.report.oneFamily = true;
    return w.sameFamily === true;
  }

  /**
   * A structured call to another family. An unreadable answer is asked again once, then the
   * role's next rung (if the policy has one outside the producer's family) gets one try. A second
   * opinion (`alone`) has no stand-in: the next in line may be the very model it argues with.
   */
  async schemaCall(role: string, build: (w: Worker) => WorkerCall, stepKey: string, kind: 'produce' | 'verify', first?: Worker, alone = false) {
    let w = first ?? this.otherFamily(role);
    let r = await this.call(w, build(w), stepKey, kind);
    if (!r.ok && FORMAT_FAILURE.test(r.reason)) {
      const again = build(w);
      r = await this.call(w, { ...again, prompt: `${again.prompt}\n\nYour previous answer could not be read. Reply with only the JSON object the schema describes, nothing else.` }, stepKey, kind);
    }
    if (alone) return { r, w };
    if (!r.ok && (limitReached(r) || r.result?.notAllowed)) {
      // The account's last slot is gone, or the provider's own limit is; the next pick skips it.
      try {
        const next = this.dispatcher.pick(role, { avoidFamily: this.producer.family });
        if (this.mayCheck(next) && (next.agentId !== w.agentId || next.model !== w.model)) {
          w = next;
          r = await this.call(w, build(w), stepKey, kind);
        }
      } catch (e) {
        this.log(stepKey, false, `no fallback worker: ${(e as Error).message}`);
      }
    }
    if (!r.ok && FORMAT_FAILURE.test(r.reason)) {
      try {
        // Continue after the rung that failed; the policy checks the recorded failures.
        const next = this.dispatcher.pick(role, { avoidFamily: this.producer.family, attempt: (w.rung ?? 0) + 1, taskId: this.taskId, stepKey });
        if (this.mayCheck(next) && (next.agentId !== w.agentId || next.model !== w.model || next.effort !== w.effort)) {
          w = next;
          r = await this.call(w, build(w), stepKey, kind);
        }
      } catch (e) {
        this.log(stepKey, false, `no fallback worker: ${(e as Error).message}`);
      }
    }
    return { r, w };
  }

  spent(): number {
    return this.store.weightedTokens(this.taskId);
  }

  /** Whether a second model may still argue here: from medium risk on, while tokens are left for the work. */
  mayArgue(step: string): boolean {
    if (this.risk === 'low') return false;
    const used = this.spent();
    if (used < TASK_TOKEN_CAP[this.risk] * TALK_UNTIL) return true;
    this.log(step, false, `no second opinion: ${used} of ${TASK_TOKEN_CAP[this.risk]} tokens are used and the rest is kept for the work`);
    return false;
  }

  /** True (and the task is parked) once the task has used its token cap: more rounds need the owner. */
  overCap(step: string): boolean {
    const used = this.spent();
    if (used < TASK_TOKEN_CAP[this.risk]) return false;
    this.log(step, false, `token cap reached (${used} of ${TASK_TOKEN_CAP[this.risk]}); no further rounds`);
    this.ask(`the task used ${used} tokens, over its ${TASK_TOKEN_CAP[this.risk]} cap, without passing; continue, change the request, or drop it?`);
    return true;
  }

  /** Stops the task without blaming the work: it goes on from its last stage once this computer is well again. */
  computer(g: Gate, fault: string): TaskError {
    this.cutBy = `${COMPUTER}: ${g.name}: ${fault}`;
    return new TaskError(this.cutBy);
  }

  /**
   * One check. A failure that looks like this computer's gets a second run, then the same check runs on
   * the code from before the task: when that fails the same way now and did not at the start, the work
   * is not what broke, and the task waits instead of paying for fix rounds.
   */
  async measure(g: Gate, dir = this.dir): Promise<GateResult> {
    const rec = { store: this.store, taskId: this.taskId };
    const first = runGate(dir, g, rec);
    if (first.ok || !first.fault) return first;
    const r = runGate(dir, g, rec);
    const before = this.baseRuns.get(g.name);
    if (r.ok || !r.fault || !before || before.fault) return r;
    const old = await withReadWorktree(this.o.repo, this.wt.base, async (wt) => {
      linkNodeModules(wt);
      return runGate(wt.dir, g);
    });
    if (!old.ok && old.fault === r.fault) throw this.computer(g, r.fault);
    return r;
  }

  /** Every check on the current tree: lock, bypass scan, dependencies, risk, all gates vs. baseline. */
  async check(since: string, extraRed: string[] = []): Promise<Checked> {
    const res: Checked = { ok: false, failures: [], asks: [], tampered: [], diff: '' };
    res.tampered = verifyLock(this.dir, this.lock).map((v) => `${v.file} (${v.change})`);
    if (res.tampered.length) return res;
    this.git(this.dir, ['add', '-A']);
    res.diff = this.git(this.dir, ['diff', '--cached', since]).out;
    for (const h of scanForBypass(res.diff)) res.failures.push(`${h.file}:${h.line} ${h.rule}: ${h.text}`);
    const clean = hygiene(this.dir, res.diff);
    res.failures.push(...clean.fail);
    for (const s of clean.signal) if (!this.signals.includes(s)) this.signals.push(s);
    for (const d of await checkNewDependencies(this.dir, this.wt.base, this.o.fetch)) {
      if (d.decision === 'block') res.failures.push(`dependency ${d.dep.name}: ${d.reason}`);
      if (d.decision === 'ask') res.asks.push(`dependency ${d.dep.name} (${d.dep.ecosystem}${d.dep.previousSpec ? `, was ${d.dep.previousSpec}` : ''}): ${d.reason}`);
    }
    const now = riskOfChange(changedFiles(this.git(this.dir, ['diff', '--cached', this.wt.base]).out));
    if (RISK_ORDER.indexOf(now) > RISK_ORDER.indexOf(this.risk)) {
      this.risk = this.store.raiseRisk(this.taskId, now);
      const why = highRiskFiles(changedFiles(this.git(this.dir, ['diff', '--cached', this.wt.base]).out));
      this.log('risk', false, `risk raised to ${this.risk} by ${why.slice(0, 5).join(', ')}; the token cap is now ${TASK_TOKEN_CAP[this.risk]}`);
    }
    if (RISK_ORDER.indexOf(this.risk) > RISK_ORDER.indexOf(this.startRisk)) {
      res.asks.push(`risk rose from ${this.startRisk} to ${this.risk} (auth, migration, payment, CI or similar files); this task ran with ${this.startRisk}-risk safeguards`);
    }
    for (const g of this.gates) {
      const r = await this.measure(g);
      if (g === this.testGate) {
        res.test = r;
        const v = compareToBaseline(this.baseline, r);
        if (v.needsOwner) res.asks.push(`test run: ${v.reason}`);
        if (v.blocking) res.failures.push(`${g.name}: ${v.reason}${v.newFailures.length ? ` — failing: ${v.newFailures.join(', ')}` : ''}\n${failureExcerpt(r.text)}`);
        if ((r.tests?.executed ?? 0) < this.minExecuted) res.failures.push(`${g.name}: ${r.tests?.executed ?? 0} tests ran, fewer than the ${this.minExecuted} that ran with the acceptance tests`);
        const stillRed = extraRed.filter((n) => r.tests?.failedNames.some((f) => f.includes(n)));
        if (stillRed.length) res.failures.push(`still failing: ${stillRed.join(', ')}`);
      } else {
        const v = compareOtherGate(this.baseRuns.get(g.name), r);
        if (v.blocking) res.failures.push(`${g.name}: ${v.reason}\n${failureExcerpt(r.text)}`);
      }
    }
    res.ok = !res.failures.length;
    return res;
  }

  /** Locked tests changed: the change is kept for the owner, the task waits. */
  onTamper(step: string, c: Checked): StageResult {
    this.log(step, false, `test lock broken: ${c.tampered.join(', ')}`);
    this.ask(`the producer changed locked tests, test settings or the plan: ${c.tampered.join(', ')}; the change is kept on the branch for you to judge`);
    return 'beklemede';
  }
}

/** Moves a branch only from where it was last seen, and never under somebody's checkout. False: it was left alone. */
export function publishBranch(git: ReturnType<typeof makeGit>, repo: string, branch: string, commit: string, seen: string): boolean {
  if (git(repo, ['worktree', 'list', '--porcelain']).out.split(/\r?\n/).includes(`branch refs/heads/${branch}`)) return false;
  try {
    git(repo, ['update-ref', `refs/heads/${branch}`, commit, seen || '0'.repeat(commit.length)]);
    return true;
  } catch {
    return false;
  }
}
