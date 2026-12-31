// Shared contract for every agent adapter. The engine only talks to agents through this.

export type Family = 'claude' | 'gpt' | 'gemini';

/** read: may inspect files only. write: may edit files inside cwd. */
export type AccessMode = 'read' | 'write';

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  additionalProperties?: boolean | JsonSchema;
  [key: string]: unknown;
}

export interface AgentCall {
  /** Full prompt text. Sent on stdin where the CLI supports it. */
  prompt: string;
  /**
   * cwd is a throwaway copy. Required for read-mode calls on adapters whose CLI does not
   * enforce read-only (the engine guard only detects, it does not revert).
   */
  disposableCwd?: boolean;
  /** Working directory; the agent must not leave it. */
  cwd: string;
  mode: AccessMode;
  /** Expected shape of the final answer. Omit for free text. */
  schema?: JsonSchema;
  model?: string;
  /** Reasoning effort where the CLI supports it (low|medium|high|xhigh). */
  effort?: string;
  /** Hard wall-clock limit; the process tree is killed when it passes. */
  timeoutMs: number;
  /**
   * Extra shell commands the agent may run in write mode, e.g. "npm test". Only the claude adapter
   * has a per-command allow list; codex runs commands inside its workspace-write sandbox and agy in
   * accept-edits mode, so for them this field has no effect.
   */
  allowCommands?: string[];
  /** Everything the answer needs is in the prompt: the CLI gets no tools where it can be told so. */
  toolFree?: boolean;
  /** Stop the call once the agent has used more tools than this (it is exploring, not answering). */
  maxToolCalls?: number;
  /** Stop the call once it has cost more than this (cached tokens count a tenth), where the CLI tells it while it works. */
  maxTokens?: number;
  /** The agent may search and read the web (research steps only). */
  web?: boolean;
  /** Pictures the agent must look at (absolute paths inside cwd). */
  images?: string[];
  /** The account's own picture tool is open for this call (adapters with canDraw only). */
  draw?: boolean;
  /** Continue this CLI session instead of starting cold (adapters with canResume only). */
  resumeSession?: string;
}

export interface LimitWindow {
  usedPercent: number;
  windowMinutes: number;
  /** Unix seconds. */
  resetsAt: number;
}

/** The short window (about five hours) and the weekly one. */
export interface AccountLimits { primary?: LimitWindow; secondary?: LimitWindow }

/** What the CLI itself says worked, beside what it was asked for. */
export interface RanOn { model: string; effort?: string }

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  /** true when the numbers are an estimate, not reported by the CLI. */
  estimated: boolean;
}

export interface AgentResult {
  agentId: string;
  ok: boolean;
  /** Parsed and schema-valid answer when a schema was given; otherwise the final text. */
  output: unknown;
  /** Final answer text as the CLI returned it. */
  text: string;
  usage: Usage;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  rateLimited: boolean;
  limits?: AccountLimits;
  /** Absent when the CLI does not say. */
  ranOn?: RanOn;
  /** The owner does not allow the model that worked: nothing it said is used. */
  notAllowed?: string;
  /** Pictures the call drew, oldest first. */
  pictures?: string[];
  /** Files a read-mode call changed. Present only when the engine caught a violation. */
  readOnlyViolation?: string[];
  /** Session id the CLI reported; a later call may continue it. */
  sessionId?: string;
  error?: string;
  /** Raw stdout/stderr, truncated, for debugging and capability probes. */
  rawStdout: string;
  rawStderr: string;
}

/** What an adapter needs from the runner: how to start the process. */
export interface Invocation {
  command: string;
  args: string[];
  stdin?: string;
  /** Extra environment entries on top of the sanitized base environment. */
  env?: Record<string, string>;
  /** Temp files the adapter created; the runner reads outputFile and deletes all. */
  outputFile?: string;
  tempFiles?: string[];
}

export interface RawRun {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Set when the runner stopped the call because of maxToolCalls or maxTokens. */
  braked?: string;
  /** What a call that was stopped had used by then, when the CLI tells it while it works. */
  spent?: Usage;
  outputFileText?: string;
}

export interface Parsed {
  text: string;
  /** Structured value when the CLI returned one natively. */
  structured?: unknown;
  usage: Usage;
  isError?: boolean;
  pictures?: string[];
  sessionId?: string;
  /** Error text the CLI reported in its own output (not stderr). */
  errorMessage?: string;
}

export interface AgentAdapter {
  id: string;
  /** False when probes showed the CLI writes files in its read-only mode (agy). */
  readOnlyEnforced?: boolean;
  /** Families this adapter can serve; the model decides which one a call uses. */
  families: Family[];
  /** Family of the model a call will actually run. */
  familyOf(model: string | undefined): Family;
  /** Environment variable names (beyond the base allowlist) this CLI needs. */
  envPassthrough: string[];
  /** Fixed extra env this agent always gets (e.g. CODEX_HOME). */
  fixedEnv: Record<string, string>;
  /** True when resumeSession works for this CLI. */
  canResume?: boolean;
  /** True when the CLI can draw pictures from the membership. */
  canDraw?: boolean;
  /** How full the account is, read free of charge from the CLI itself (agy). */
  remaining?(): AccountLimits | undefined;
  /** How full the account was, when the CLI says so in its output (claude). */
  limitsIn?(stdout: string): AccountLimits | undefined;
  /** The model that worked, when the CLI says so in its output or its own session log. */
  ranOn?(stdout: string): RanOn | undefined;
  /** The part of stdout that says why a call failed; without it all of stdout is searched for limit messages. */
  failureText?(stdout: string): string;
  /** Identity of the tool use one stdout line reports, if any (lines of one use share it). */
  toolUse?(line: string): string | undefined;
  /** Made before the call starts; reads what the call has used so far (agy says nothing before its end). */
  meter?(call: AgentCall): (stdout: string) => Usage | undefined;
  build(call: AgentCall, tmpDir: string): Invocation;
  parse(run: RawRun, call: AgentCall): Parsed;
}
