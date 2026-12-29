// Minimal Review mode: one blind, read-only, cross-family review.
// The reviewer sees the original request and the code, never the producer's own opinion.

import type { JsonSchema } from '../agents/types.ts';
import { CALL_TIMEOUT_MS, overheadTokens, tokenAlarm } from '../router/budget.ts';
import { buildRepoMap } from '../context/repomap.ts';
import { estimateTokens } from '../skills/compress.ts';
import { buildPack } from '../context/pack.ts';
import { assemblePrompt } from '../context/assemble.ts';
import { Store, type Risk } from '../store/db.ts';
import { packetWork } from './packet.ts';
import type { Dispatcher } from './dispatch.ts';
import { ownDispatcher } from './dispatch.ts';

export const FINDINGS_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['summary', 'findings', 'missing_context'],
  properties: {
    summary: { type: 'string' },
    missing_context: { type: 'array', items: { type: 'string' } },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'file', 'line', 'claim', 'evidence', 'fix'],
        properties: {
          severity: { enum: ['critical', 'high', 'medium', 'low'] },
          file: { type: 'string' },
          line: { type: 'integer' },
          claim: { type: 'string' },
          evidence: { type: 'string' },
          fix: { type: 'string' },
        },
      },
    },
  },
};

/** Reviews inside a task: a serious finding brings the test that shows it (no second call for proofs). */
export const PROVEN_FINDINGS_SCHEMA: JsonSchema = structuredClone(FINDINGS_SCHEMA);
{
  const item = PROVEN_FINDINGS_SCHEMA.properties!.findings.items!;
  item.properties!.test = { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] };
  item.required = [...item.required!, 'test'];
}

export interface Finding {
  severity: 'critical' | 'high' | 'medium' | 'low';
  file: string;
  line: number;
  claim: string;
  evidence: string;
  fix: string;
  test?: { path: string; content: string };
}

export interface ReviewOptions {
  cwd: string;
  request: string;
  /** Policy role that decides account, model and effort. */
  role?: string;
  /** Injected in tests. */
  dispatcher?: Dispatcher;
  risk?: Risk;
  diffBase?: string;
  /** Review only these paths (large reviews go in parts). */
  paths?: string[];
  /** Pack size; default 20k. One larger review is cheaper than several parts (each pays the CLI overhead). Max 60k. */
  packTokens?: number;
  /** Review a pack that does not show the whole change (findings then cover only part of it). */
  allowPartial?: boolean;
  /** Build the prompt and resolve the model, but do not call it. */
  dryRun?: boolean;
  /** Refuse to call when the assembled prompt is larger than this. */
  maxPromptTokens?: number;
}

export const REVIEW_TEMPLATE = `Review the change for real defects: correctness bugs, security holes, broken edge cases,
race conditions, resource leaks, and mismatches with the request.
Everything you need is in the Context below: the request, the diff (new files appear in full),
call sites of changed symbols, and a repo map of signatures with line numbers.
You have no tools and no repository access: judge from the Context alone. When a definition you
must check is missing there, name it in missing_context instead of guessing.
Rules:
- Every finding needs evidence: quote the exact code (file:line) and explain the failing input or state.
- No style nits, no praise, no speculative "could be better". If unsure, leave it out.
- Severity: critical = security/data loss; high = wrong behavior in normal use; medium = edge case; low = minor.
- Return an empty findings list if you find nothing real.`;

export interface ReviewResult {
  ok: boolean;
  findings: Finding[];
  summary: string;
  missingContext?: string[];
  /** Set when a partial review was allowed: what the reviewer did not see. */
  incomplete?: string[];
  error?: string;
  tokens?: string;
  promptTokens?: number;
  alarm?: string;
  chosen?: string;
}

export async function runReview(o: ReviewOptions): Promise<ReviewResult> {
  const store = Store.forProject(o.cwd);
  try {
    const risk = o.risk ?? 'medium';
    const runId = store.createRun({ mode: 'review', title: o.request.slice(0, 80), budgetCalls: 2 });
    const pack = buildPack({ cwd: o.cwd, request: o.request, diffBase: o.diffBase, paths: o.paths, maxTokens: Number.isInteger(o.packTokens) ? Math.min(Math.max(o.packTokens!, 5_000), 60_000) : 40_000 });
    const map = buildRepoMap({ cwd: o.cwd, priority: pack.changedFiles, maxTokens: 3_000 });
    const context = `${pack.text}\n\n<repo_map>\n${map.text}</repo_map>`;
    const prompt = assemblePrompt({ stepTemplate: REVIEW_TEMPLATE, context });
    const promptTokens = estimateTokens(prompt);
    if (pack.incomplete.length && !o.allowPartial) {
      return { ok: false, findings: [], summary: '', promptTokens, error: `pack is incomplete (${pack.incomplete.join('; ')}); review in parts with --paths` };
    }
    const cap = o.maxPromptTokens ?? 70_000;
    if (promptTokens > cap) {
      return { ok: false, findings: [], summary: '', promptTokens, error: `prompt is ~${promptTokens} tokens (cap ${cap}); review in parts with --paths` };
    }

    // The same door as tasks: real account limits, daily caps and pool balance all apply.
    const d = o.dispatcher ?? ownDispatcher(store, o.cwd);
    const pick = d.pick(o.role ?? 'factory_self_review');
    const chosen = `${pick.agentId} · ${pick.model}${pick.effort ? ' · ' + pick.effort : ''} — ${pick.why}`;
    if (o.dryRun) {
      const expected = promptTokens + overheadTokens(pick.agentId);
      return { ok: true, findings: [], summary: `dry run: ${pack.changedFiles.length} changed files, map ${map.files} files, expected input ~${expected} tokens`, promptTokens, chosen, ...(pack.incomplete.length ? { incomplete: pack.incomplete } : {}) };
    }
    const g = await packetWork(d, pick, { prompt, schema: FINDINGS_SCHEMA, timeoutMs: CALL_TIMEOUT_MS[risk] }, { runId, stepKey: 'review', kind: 'verify' });
    if (!g.result) return { ok: false, findings: [], summary: '', error: g.ok ? 'no result' : g.reason, chosen, promptTokens };
    const r = g.result;
    const tokens = `${r.usage.inputTokens ?? '?'} in (${r.usage.cachedInputTokens ?? 0} cached) / ${r.usage.outputTokens ?? '?'} out${r.usage.estimated ? ' (estimated)' : ''}`;
    const alarm = tokenAlarm(pick.agentId, promptTokens, r.usage.inputTokens);
    if (!g.ok) return { ok: false, findings: [], summary: '', error: g.reason, tokens, chosen, promptTokens, alarm };
    const out = r.output as { summary: string; findings: Finding[]; missing_context: string[] };
    return { ok: true, findings: out.findings, summary: out.summary, missingContext: out.missing_context, tokens, chosen, promptTokens, alarm, ...(pack.incomplete.length ? { incomplete: pack.incomplete } : {}) };
  } finally {
    store.close();
  }
}
