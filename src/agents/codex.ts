// Codex CLI `exec`. One adapter per CODEX_HOME so each ChatGPT account keeps its own quota.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveLauncher } from './resolve.ts';
import { findUsage, parseJsonLines } from './parse-util.ts';
import type { AgentAdapter, AgentCall, Invocation, JsonSchema, Parsed, RanOn, RawRun } from './types.ts';
import { newestSessions } from '../store/ledger.ts';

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

/** Codex does not print its model; the session's own log names it for every turn. A continued session keeps its old file. */
function ranOn(home: string, stdout: string): RanOn | undefined {
  const thread = (parseJsonLines(stdout).find((e) => (e as { type?: string }).type === 'thread.started') as { thread_id?: string } | undefined)?.thread_id;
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
