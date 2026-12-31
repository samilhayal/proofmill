// Antigravity CLI print mode. Serves Gemini models and, from a separate quota pool, Claude models.

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveLauncher } from './resolve.ts';
import { extractJson, findUsage } from './parse-util.ts';
import { agyLimits, readAgyUsage } from '../router/agy-usage.ts';
import type { AgentAdapter, AgentCall, Family, Invocation, Parsed, RawRun } from './types.ts';

const TEXT_KEYS = ['result', 'response', 'text', 'output', 'content', 'message'];

function pickText(doc: Record<string, unknown>): string {
  for (const k of TEXT_KEYS) {
    const v = doc[k];
    if (typeof v === 'string') return v;
  }
  return '';
}

// Claude models through agy are off by default: quality was poor in
// practice. Pass allowClaude=true only when the owner enables the emergency fallback.
export function agyAdapter(opts: { allowClaude?: boolean } = {}): AgentAdapter {
  return {
    id: 'agy',
    families: opts.allowClaude ? ['gemini', 'claude'] : ['gemini'],
    // Probe 2026-12-19: `--mode plan` still wrote a file.
    readOnlyEnforced: false,
    familyOf: (model): Family => (model?.startsWith('claude') ? 'claude' : 'gemini'),
    envPassthrough: [],
    fixedEnv: {},
    remaining: () => agyLimits(readAgyUsage()),
    toolUse(line) {
      if (!line.includes('"step_update"')) return undefined;
      try {
        const s = (JSON.parse(line) as { step_update?: { step_index?: number; step_type?: string } }).step_update;
        return s?.step_type && !/^(user_input|agent_response|thinking|system)/.test(s.step_type) ? String(s.step_index) : undefined;
      } catch {
        return undefined;
      }
    },
    ranOn(stdout) {
      const line = stdout.split('\n').find((l) => l.includes('"event":"init"'));
      try {
        const model = line && (JSON.parse(line) as { init?: { model?: unknown } }).init?.model;
        return typeof model === 'string' && model ? { model } : undefined;
      } catch {
        return undefined;
      }
    },
    build(call: AgentCall, tmpDir: string): Invocation {
      if (!opts.allowClaude && call.model?.startsWith('claude')) {
        throw new Error('agy Claude models are disabled; use the claude agent');
      }
      const launcher = resolveLauncher('agy');
      const tempFiles: string[] = [];
      const seconds = Math.max(1, Math.floor(call.timeoutMs / 1000));
      // The prompt goes on stdin as one stream-json message: as an argument, a packed prompt passes
      // Windows' ~32k-character command-line limit and the process never starts.
      const args = [
        ...launcher.prefix,
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--print-timeout', `${seconds}s`,
        '--mode', call.mode === 'write' ? 'accept-edits' : 'plan',
        '--disable-slash-commands',
        // The user's MCP servers (Figma) are configured globally; a worker call must not reach them.
        '--settings', JSON.stringify({ permissions: { deny: ['mcp(*)'] } }),
      ];
      if (call.model) args.push('--model', call.model);
      if (call.effort) args.push('--effort', call.effort);
      if (call.schema) {
        const schemaFile = path.join(tmpDir, 'schema.json');
        writeFileSync(schemaFile, JSON.stringify(call.schema));
        tempFiles.push(schemaFile);
        args.push('--json-schema', schemaFile);
      }
      const stdin = `${JSON.stringify({ event: 'user', message: { content: call.prompt } })}\n`;
      return { command: launcher.command, args, stdin, tempFiles };
    },
    parse(run: RawRun): Parsed {
      let doc: Record<string, unknown> | undefined;
      let streamed = false;
      // stream-json: the last "result" event carries what --output-format json would print.
      for (const line of run.stdout.split('\n').reverse()) {
        if (!line.trim().startsWith('{')) continue;
        try {
          const ev = JSON.parse(line) as { event?: string; result?: Record<string, unknown> };
          if (typeof ev.event === 'string') streamed = true;
          if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
            doc = ev.result;
            break;
          }
        } catch {
          /* not a JSON line */
        }
      }
      // A stream that ended without its result event is cut off, never an empty success.
      if (!doc && streamed) return { text: run.stdout.trim(), usage: { estimated: true }, isError: true };
      if (!doc) {
        try {
          doc = extractJson(run.stdout) as Record<string, unknown>;
        } catch {
          return { text: run.stdout.trim(), usage: { estimated: true }, isError: true };
        }
      }
      const structured = doc.structured_output ?? doc.structuredOutput;
      return {
        text: pickText(doc),
        structured,
        usage: findUsage(doc) ?? { estimated: true },
        isError: doc.is_error === true || Boolean(doc.error) || doc.status === 'ERROR',
      };
    },
  };
}
