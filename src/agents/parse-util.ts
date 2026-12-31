// Helpers shared by adapters for pulling JSON and token usage out of CLI output.

import type { Usage } from './types.ts';

/** Parses JSON from a model answer that may be wrapped in ``` fences or prose. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through
  }
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      // fall through
    }
  }
  const start = trimmed.search(/[{[]/);
  const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
  if (start !== -1 && end > start) {
    return JSON.parse(trimmed.slice(start, end + 1));
  }
  throw new Error('no JSON found in answer');
}

/** Parses newline-delimited JSON, skipping lines that are not JSON. */
export function parseJsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      // ignore partial lines
    }
  }
  return out;
}

const INPUT_KEYS = ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokenCount', 'prompt', 'input'];
const OUTPUT_KEYS = ['output_tokens', 'outputTokens', 'completion_tokens', 'candidatesTokenCount', 'candidates', 'output'];
const CACHED_KEYS = ['cached_input_tokens', 'cache_read_input_tokens', 'cache_read_tokens', 'cachedContentTokenCount', 'cached'];

function pickNumber(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

/**
 * Walks any JSON value and returns the last object that looks like a token usage record.
 * CLIs report usage in different shapes; the probe records which shape each one uses.
 */
export function findUsage(value: unknown): Usage | undefined {
  let found: Usage | undefined;
  const visit = (v: unknown, depth: number): void => {
    if (depth > 8 || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      v.forEach((x) => visit(x, depth + 1));
      return;
    }
    const obj = v as Record<string, unknown>;
    const input = pickNumber(obj, INPUT_KEYS);
    const output = pickNumber(obj, OUTPUT_KEYS);
    if (input !== undefined && output !== undefined) {
      found = { inputTokens: input, outputTokens: output, cachedInputTokens: pickNumber(obj, CACHED_KEYS), estimated: false };
    }
    for (const child of Object.values(obj)) visit(child, depth + 1);
  };
  visit(value, 0);
  return found;
}

/** Tokens at what they cost: a cached one counts a tenth. Claude reports cached input apart, the others inside the input. */
export function weighted(family: string | null, u: Pick<Usage, 'inputTokens' | 'cachedInputTokens' | 'outputTokens'>): number {
  const [i, c] = [u.inputTokens ?? 0, u.cachedInputTokens ?? 0];
  return (family === 'claude' || c > i ? i : i - c) + c / 10 + (u.outputTokens ?? 0);
}

/** Rough estimate used only when a CLI reports nothing: ~4 characters per token. */
export function estimateUsage(prompt: string, answer: string): Usage {
  return { inputTokens: Math.ceil(prompt.length / 4), outputTokens: Math.ceil(answer.length / 4), estimated: true };
}

const RATE_LIMIT = /rate.?limit|usage limit|quota (?:exceeded|exhausted)|too many requests|\b429\b|limit reached|resource.?exhausted/i;

export function looksRateLimited(...texts: string[]): boolean {
  return texts.some((t) => RATE_LIMIT.test(t));
}

/** Instruction appended to prompts for CLIs without native schema support. */
export function schemaInstruction(schema: unknown): string {
  return `\n\nReturn ONLY one JSON value matching this JSON Schema. No prose, no code fences.\nSchema: ${JSON.stringify(schema)}`;
}
