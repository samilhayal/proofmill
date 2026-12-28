// Claude Code in print mode. Prompt on stdin, JSON result on stdout.

import { resolveLauncher } from './resolve.ts';
import { extractJson, findUsage, schemaInstruction } from './parse-util.ts';
import type { AgentAdapter, AgentCall, Invocation, Parsed, RawRun } from './types.ts';

const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const WRITE_TOOLS = [...READ_TOOLS, 'Edit', 'Write'];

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
        '--output-format', 'json',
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
    parse(run: RawRun): Parsed {
      let doc: Record<string, unknown>;
      try {
        doc = extractJson(run.stdout) as Record<string, unknown>;
      } catch {
        return { text: run.stdout.trim(), usage: { estimated: true }, isError: true };
      }
      const text = typeof doc.result === 'string' ? doc.result : '';
      return {
        text,
        structured: doc.structured_output,
        usage: findUsage(doc.usage) ?? { estimated: true },
        isError: doc.is_error === true || doc.subtype === 'error',
      };
    },
  };
}
