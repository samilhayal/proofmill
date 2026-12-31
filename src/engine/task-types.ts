// Public types of the task engine and the rules every stage shares.

import type { Fetch } from '../gates/deps.ts';
import type { Gate } from '../gates/gates.ts';
import type { Risk, Store, TaskStatus } from '../store/db.ts';
import type { Dispatcher } from './dispatch.ts';

export type Mode = 'quick' | 'feature' | 'debug';

export interface TaskOptions {
  repo: string;
  base: string;
  mode: Mode;
  /** The owner's words, verbatim. */
  request: string;
  risk?: Risk;
  /**
   * S = small (axis "S" path / UAEF size): with low risk the blind review is skipped when the
   * produced change really is small (measured on the diff) and no scan raised a signal.
   */
  size?: 'S' | 'M' | 'L';
  /** The change is something people see: design method notes and the project's design rules go along. */
  ui?: boolean;
  /** What other workers are building at the same time; only the producer reads it. */
  alongside?: string;
  /** Decisions of parts that already joined; only the producer reads it. */
  earlier?: string;
  /** Numbers of the plan's rules this task must meet; each needs a test or robot flow that carries it. */
  rules?: string[];
  /** Who was asked to write the code; a continued run goes to the same one. */
  by?: 'sohbet' | 'isci';
  /** Told the task's number as soon as it exists. */
  onTask?: (taskId: number) => void;
  /** Told about a passed task before its saved state is dropped. */
  onDone?: (report: TaskReport) => void;
  dispatcher: Dispatcher;
  store: Store;
  /** Override gate detection (tests). */
  gates?: Gate[];
  /** Registry lookup for new packages (tests inject a fake). */
  fetch?: Fetch;
  /** Keep the worktree after the run (debugging). */
  keepWorktree?: boolean;
}

export interface StepLog {
  step: string;
  ok: boolean;
  note: string;
}

export interface TaskReport {
  taskId: number;
  runId: number;
  mode: Mode;
  risk: Risk;
  status: TaskStatus;
  branch?: string;
  commit?: string;
  steps: StepLog[];
  /** Questions only the owner can answer (new package, risk rise, changed tests, unproven critical). */
  asks: string[];
  /** The writer's own family checked the work: the only one on this machine. */
  oneFamily?: boolean;
  findings: { id: number; severity: string; status: string; claim: string }[];
  /** Names and shapes the producer had to choose and other parts must follow. */
  decisions?: string[];
  /** The plan, not the code, has to change before this work can pass. */
  replan?: { cause: 'request' | 'test'; where: string; problem: string; owner: boolean; suggestion: string };
  /** Stopped by a limit, not by its result: `proofmill continue` goes on with it. */
  paused?: string;
  reportFile?: string;
  /** Tokens per model call; cached input is shown apart because it costs far less quota. */
  spend?: { step: string; agent: string; input: number; cached: number; output: number; estimated: boolean }[];
}

export class TaskError extends Error {}

/** Paths that make a change high risk whatever the task started as. */
const HIGH_RISK_PATH = /(^|\/)(auth|authentication|authorization|credentials?|login|session|passwords?|rls|migrations?|payments?|billing|stripe|crypto|security)([/._-]|$)|(^|\/)(secrets?|polic(y|ies))(\/|\.[^/]*$|$)|(^|\/)supabase\/|(^|\/)\.github\/workflows\/|\.sql$/i;

/** The files that make a change high risk, so the report can name them. */
export function highRiskFiles(files: string[]): string[] {
  return files.filter((f) => HIGH_RISK_PATH.test(f));
}

export function riskOfChange(files: string[]): Risk {
  return highRiskFiles(files).length ? 'high' : 'low';
}
