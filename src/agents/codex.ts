// Codex CLI `exec`. One adapter per CODEX_HOME so each ChatGPT account keeps its own quota.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveLauncher } from './resolve.ts';
import { findUsage, parseJsonLines } from './parse-util.ts';
import type { AgentAdapter, AgentCall, Invocation, JsonSchema, Parsed, RanOn, RawRun, Usage } from './types.ts';
import { newestSessions, tail } from '../store/ledger.ts';

/**
 * OpenAI strict structured output requires every object to list all properties as required
 * and set additionalProperties:false. Optional properties become nullable; the validator
 * treats null on a non-required property as absent.
 */
export function toStrictSchema(schema: JsonSchema): JsonSchema {
  const out: JsonSchema = { ...schema };
  if (schema.properties) {
    const required = new Set(schema.required ?? []);
    const props: Record<string, JsonSchema> = {};
    for (const [key, sub] of Object.entries(schema.properties)) {
      let s = toStrictSchema(sub);
      if (!required.has(key) && s.type !== undefined) {
        const types = Array.isArray(s.type) ? s.type : [s.type];
        s = { ...s, type: types.includes('null') ? types : [...types, 'null'] };
      }
      props[key] = s;
    }
    out.properties = props;
    out.required = Object.keys(props);
    out.additionalProperties = false;
  }
  if (schema.items) out.items = toStrictSchema(schema.items);
  return out;
}

/** Features the factory never needs; each one adds tools and instructions to every prompt. */
export const CODEX_DISABLED_FEATURES = [
  'apps', 'plugins', 'remote_plugin', 'hooks', 'computer_use', 'browser_use', 'browser_use_external',
  'in_app_browser', 'image_generation', 'skill_search', 'skill_mcp_dependency_install', 'goals',
  'tool_suggest', 'mentions_v2', 'workspace_dependencies',
];

function errorMessage(events: unknown[]): string | undefined {
  for (const e of [...events].reverse()) {
    const ev = e as { type?: string; error?: { message?: string }; message?: string };
    if (ev.type === 'turn.failed' || ev.type === 'error') {
      const raw = ev.error?.message ?? ev.message ?? '';
      const inner = raw.match(/"message":"((?:[^"\\]|\\.)*)"/);
      return (inner ? inner[1].replace(/\\"/g, '"') : raw).slice(0, 300);
    }
  }
  return undefined;
}

/** Tools a call that has everything in its prompt does not need. */
const CODEX_TOOL_FEATURES = ['shell_tool', 'unified_exec', 'view_image', 'multi_agent'];

/** Codex keeps what one session drew in a folder of its own. */
function drawn(home: string, thread: string): string[] {
  const dir = path.join(home, 'generated_images', path.basename(thread));
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).map((f) => path.join(dir, f)).sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
}

const threadOf = (stdout: string) => (parseJsonLines(stdout).find((e) => (e as { type?: string }).type === 'thread.started') as { thread_id?: string } | undefined)?.thread_id;

/** All a session has used, from the end of its log: Codex notes it there after every step, not in its output. */
function sessionTotal(file: string): Usage | undefined {
  const line = tail(file).split('\n').findLast((l) => l.includes('"token_count"') && l.includes('"total_token_usage"'));
  const u = line && (parseJsonLines(line)[0] as { payload?: { info?: { total_token_usage?: Record<string, number> } } } | undefined)?.payload?.info?.total_token_usage;
  return u ? { inputTokens: u.input_tokens ?? 0, cachedInputTokens: u.cached_input_tokens ?? 0, outputTokens: u.output_tokens ?? 0, estimated: false } : undefined;
}

/** A continued session goes on counting where it was, so what it had used before is taken off. */
export function codexMeter(home: string, resumed: string | undefined): (stdout: string) => Usage | undefined {
  const find = (id: string) => newestSessions(home, Infinity).find((f) => path.basename(f).includes(id));
  let file = resumed ? find(resumed) : undefined;
  const before = file ? sessionTotal(file) : undefined;
  return (stdout) => {
    const thread = file ? undefined : threadOf(stdout);
    if (thread) file = find(thread);
    const now = file ? sessionTotal(file) : undefined;
    if (!now || !before || now.inputTokens! < before.inputTokens!) return now;
    return { inputTokens: now.inputTokens! - before.inputTokens!, cachedInputTokens: Math.max(0, now.cachedInputTokens! - before.cachedInputTokens!), outputTokens: Math.max(0, now.outputTokens! - before.outputTokens!), estimated: false };
  };
}

/** Codex does not print its model; the session's own log names it for every turn. A continued session keeps its old file. */
function ranOn(home: string, stdout: string): RanOn | undefined {
  const thread = threadOf(stdout);
  if (!thread) return undefined;
  try {
    const file = newestSessions(home, Infinity).find((f) => path.basename(f).includes(thread));
    const turn = file && parseJsonLines(readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('"turn_context"')).join('\n')).findLast((e) => (e as { type?: string }).type === 'turn_context');
    const p = (turn as { payload?: { model?: unknown; effort?: unknown } } | undefined)?.payload;
    return typeof p?.model === 'string' ? { model: p.model, ...(typeof p.effort === 'string' ? { effort: p.effort } : {}) } : undefined;
  } catch {
    return undefined; // no log, no word on it
  }
}

export function codexAdapter(id: string, codexHome: string): AgentAdapter {
  return {
    id,
    families: ['gpt'],
    familyOf: () => 'gpt',
    canResume: true,
    canDraw: true,
    toolUse(line) {
      if (!line.includes('"item.')) return undefined;
      try {
        const item = (JSON.parse(line) as { item?: { id?: string; type?: string } }).item;
        return item?.id && /^(command_execution|mcp_tool_call|collab_tool_call|web_search|file_change)$/.test(item.type ?? '') ? item.id : undefined;
      } catch {
        return undefined;
      }
    },
    ranOn: (stdout) => ranOn(codexHome, stdout),
    meter: (call) => codexMeter(codexHome, call.resumeSession),
    envPassthrough: [],
    fixedEnv: { CODEX_HOME: codexHome },
    build(call: AgentCall, tmpDir: string): Invocation {
      // The user's config.toml carries MCP servers (one with write access to a live Supabase
      // project), plugins, hooks and browser/computer tools. Factory calls must not inherit any
      // of it: ignore the user config, keep only the Windows sandbox mode, switch tools off.
      if (!call.model) throw new Error('codex: model is required (user config is ignored; policy must name the model)');
      const launcher = resolveLauncher('codex');
      const outputFile = path.join(tmpDir, 'last-message.txt');
      const tempFiles: string[] = [];
      const args = [
        ...launcher.prefix,
        'exec',
        ...(call.resumeSession ? ['resume'] : []),
        // Not ephemeral (2026-12-19): the session log carries the account's real rate-limit
        // reading, which the shared ledger uses to balance accounts.
        '--skip-git-repo-check',
        '--json',
        // `exec resume` has no -C and -s: it keeps the saved folder, and the sandbox is set as config.
        ...(call.resumeSession
          ? ['-c', `sandbox_mode="${call.mode === 'write' ? 'workspace-write' : 'read-only'}"`]
          : ['-C', call.cwd, '-s', call.mode === 'write' ? 'workspace-write' : 'read-only']),
        '-o', outputFile,
        '--ignore-user-config',
        ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="elevated"'] : []),
        '-c', `web_search="${call.web ? 'live' : 'disabled'}"`,
        ...[...CODEX_DISABLED_FEATURES.filter((f) => !call.draw || f !== 'image_generation'), ...(call.toolFree ? CODEX_TOOL_FEATURES : [])].flatMap((f) => ['--disable', f]),
        ...(call.draw ? ['--enable', 'image_generation'] : []),
        ...(call.images ?? []).flatMap((f) => ['-i', f]),
      ];
      if (call.schema) {
        const schemaFile = path.join(tmpDir, 'schema.json');
        writeFileSync(schemaFile, JSON.stringify(toStrictSchema(call.schema)));
        tempFiles.push(schemaFile);
        args.push('--output-schema', schemaFile);
      }
      if (call.model) args.push('-m', call.model);
      if (call.effort) args.push('-c', `model_reasoning_effort="${call.effort}"`);
      if (call.resumeSession) {
        if (!/^[0-9a-f-]{36}$/i.test(call.resumeSession)) throw new Error('codex: bad session id');
        args.push(call.resumeSession);
      }
      args.push('-'); // prompt from stdin
      return { command: launcher.command, args, stdin: call.prompt, outputFile, tempFiles };
    },
    parse(run: RawRun, call: AgentCall): Parsed {
      const events = parseJsonLines(run.stdout);
      const text = (run.outputFileText ?? '').trim();
      const failure = errorMessage(events);
      const started = events.find((e) => (e as { type?: string }).type === 'thread.started') as { thread_id?: string } | undefined;
      return {
        text,
        usage: findUsage(events) ?? { estimated: true },
        isError: failure !== undefined || text === '',
        errorMessage: failure,
        sessionId: started?.thread_id,
        ...(call.draw && started?.thread_id ? { pictures: drawn(codexHome, started.thread_id) } : {}),
      };
    },
  };
}
