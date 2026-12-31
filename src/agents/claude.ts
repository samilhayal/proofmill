// Claude Code in print mode. Prompt on stdin, JSON result on stdout.

import { resolveLauncher } from './resolve.ts';
import { extractJson, findUsage, schemaInstruction } from './parse-util.ts';
import type { AccountLimits, AgentAdapter, AgentCall, Invocation, LimitWindow, Parsed, RanOn, RawRun, Usage } from './types.ts';

const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const WRITE_TOOLS = [...READ_TOOLS, 'Edit', 'Write'];

/** The JSON lines of one kind, oldest first; a cut line is skipped. */
function events(stdout: string, type: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.includes(`"type":"${type}"`)) continue;
    try {
      const e = JSON.parse(line) as Record<string, unknown>;
      if (e.type === type) out.push(e);
    } catch {
      /* cut off */
    }
  }
  return out;
}

/** Every call reports how full the membership is, the owner's own use included (seen 2026-12-31, claude 2.1.351). */
export function claudeLimits(stdout: string): AccountLimits | undefined {
  const info = events(stdout, 'rate_limit_event').at(-1)?.rate_limit_info as { unifiedWindows?: Record<string, { utilization?: unknown; resetsAt?: unknown }> } | undefined;
  const win = (key: string, windowMinutes: number): LimitWindow | undefined => {
    const w = info?.unifiedWindows?.[key];
    return typeof w?.utilization === 'number' && typeof w.resetsAt === 'number' ? { usedPercent: Math.round(w.utilization * 100), windowMinutes, resetsAt: w.resetsAt } : undefined;
  };
  const [primary, secondary] = [win('five_hour', 300), win('seven_day', 10_080)];
  return primary || secondary ? { ...(primary ? { primary } : {}), ...(secondary ? { secondary } : {}) } : undefined;
}

/** What the answers so far have used. One answer comes in several lines that repeat its numbers. */
export function claudeSpent(stdout: string): Usage | undefined {
  const seen = new Map<string, Record<string, unknown>>();
  for (const e of events(stdout, 'assistant')) {
    const m = e.message as { id?: unknown; usage?: Record<string, unknown> } | undefined;
    if (typeof m?.id === 'string' && m.usage) seen.set(m.id, m.usage);
  }
  if (!seen.size) return undefined;
  const sum = (key: string) => [...seen.values()].reduce((n, u) => n + (typeof u[key] === 'number' ? u[key] : 0), 0);
  return { inputTokens: sum('input_tokens') + sum('cache_creation_input_tokens'), cachedInputTokens: sum('cache_read_input_tokens'), outputTokens: sum('output_tokens'), estimated: false };
}

/** The model of the last answer. Small helper calls the CLI makes on its own are not the worker. */
export function claudeRanOn(stdout: string): RanOn | undefined {
  const said = events(stdout, 'assistant').filter((e) => !e.parent_tool_use_id).map((e) => (e.message as { model?: unknown } | undefined)?.model);
  const model = said.findLast((m) => typeof m === 'string' && m && !m.startsWith('<')) ?? events(stdout, 'system').find((e) => e.subtype === 'init')?.model;
  return typeof model === 'string' && model ? { model } : undefined;
}

export function claudeAdapter(): AgentAdapter {
  return {
    id: 'claude',
    families: ['claude'],
    familyOf: () => 'claude',
    // Not secrets: lets the CLI reach a configured endpoint/proxy.
    envPassthrough: ['ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR'],
    fixedEnv: {},
    build(call: AgentCall): Invocation {
      const launcher = resolveLauncher('claude');
      const commands = call.mode === 'write' ? (call.allowCommands ?? []) : [];
      // Tools the model can see at all; Bash only when specific commands are allowed.
      const web = call.web && call.mode === 'read' ? ['WebSearch', 'WebFetch'] : [];
      const tools = call.toolFree ? [] : call.mode === 'write' ? [...WRITE_TOOLS, ...(commands.length ? ['Bash'] : [])] : [...(call.images?.length ? ['Read'] : READ_TOOLS), ...web];
      // Tools that run without a prompt; Bash narrowed to the listed command prefixes.
      const allowed = [...tools.filter((t) => t !== 'Bash'), ...commands.map((c) => `Bash(${c}:*)`)];
      const args = [
        ...launcher.prefix,
        '-p',
        // One JSON line per event: besides the answer it says how much of the membership is used.
        '--output-format', 'stream-json', '--verbose',
        '--no-session-persistence',
        // User settings carry hooks and plugins (and their prompt overhead); load only the
        // repo-local settings file, which is gitignored and so cannot come from a cloned repo.
        // No user/project/local settings, CLAUDE.md, hooks, plugins, skills or MCP; OAuth still works.
        '--safe-mode',
        '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--tools', tools.join(','),
        ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
        '--disallowedTools', ['Bash(git push:*)', 'Bash(git remote:*)', ...(web.length ? [] : ['WebFetch', 'WebSearch'])].join(','),
        '--permission-mode', call.mode === 'write' ? 'acceptEdits' : 'plan',
      ];
      if (call.model) args.push('--model', call.model);
      if (call.effort) args.push('--effort', call.effort);
      // --json-schema hung with no output in probes (claude 2.1.32, 2026-12-19), so the schema
      // goes into the prompt and the runner validates the answer instead.
      const stdin = call.schema ? call.prompt + schemaInstruction(call.schema) : call.prompt;
      return { command: launcher.command, args, stdin };
    },
    limitsIn: claudeLimits,
    ranOn: claudeRanOn,
    meter: () => claudeSpent,
    // Files the worker read are in the stream too; a file about quotas is not a limit.
    failureText: (stdout) => [...events(stdout, 'result'), ...events(stdout, 'rate_limit_event').filter((e) => (e.rate_limit_info as { status?: string } | undefined)?.status === 'rejected')].map((e) => JSON.stringify(e)).join('\n') || (stdout.includes('"type":"system"') ? '' : stdout),
    parse(run: RawRun): Parsed {
      let doc = events(run.stdout, 'result').at(-1);
      if (!doc) {
        // Cut off before its result, or an older CLI that prints one document.
        try {
          if (run.stdout.includes('"type":"system"')) throw new Error('no result');
          doc = extractJson(run.stdout) as Record<string, unknown>;
        } catch {
          return { text: run.stdout.trim(), usage: { estimated: true }, isError: true };
        }
      }
      const text = typeof doc.result === 'string' ? doc.result : '';
      const usage = findUsage(doc.usage) ?? { estimated: true };
      // Writing the cache is new input too, and Claude reports it apart.
      const written = (doc.usage as { cache_creation_input_tokens?: unknown } | undefined)?.cache_creation_input_tokens;
      if (usage.inputTokens !== undefined && typeof written === 'number') usage.inputTokens += written;
      return {
        text,
        structured: doc.structured_output,
        usage,
        isError: doc.is_error === true || doc.subtype === 'error',
      };
    },
  };
}
