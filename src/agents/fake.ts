// Fake agent for tests: runs a tiny Node script through the real runner, so spawning,
// timeouts, env sanitizing and parsing are exercised without calling any model.

import type { AgentAdapter, AgentCall, Family, Invocation, Parsed, RawRun } from './types.ts';

export interface FakeBehavior {
  /** Text the fake prints as its answer. */
  answer?: string;
  /** Milliseconds to sleep before answering (to test timeouts). */
  sleepMs?: number;
  exitCode?: number;
  stderr?: string;
  /** When set, the fake prints the value of this env var as its answer. */
  echoEnv?: string;
  /** When set, the fake writes this file (relative to cwd) before answering. */
  writeFile?: string;
}

export function fakeAdapter(id: string, family: Family, behave: (call: AgentCall) => FakeBehavior): AgentAdapter {
  return {
    id,
    families: [family],
    familyOf: () => family,
    envPassthrough: [],
    fixedEnv: {},
    build(call: AgentCall): Invocation {
      const b = behave(call);
      const script = `
        const b = ${JSON.stringify(b)};
        setTimeout(() => {
          if (b.writeFile) require('node:fs').writeFileSync(b.writeFile, 'x');
          const answer = b.echoEnv ? String(process.env[b.echoEnv] ?? '<unset>') : (b.answer ?? '');
          if (b.stderr) process.stderr.write(b.stderr);
          process.stdout.write(JSON.stringify({ result: answer, usage: { input_tokens: 10, output_tokens: 5 } }));
          process.exit(b.exitCode ?? 0);
        }, b.sleepMs ?? 0);`;
      return { command: process.execPath, args: ['-e', script], stdin: call.prompt };
    },
    parse(run: RawRun): Parsed {
      try {
        const doc = JSON.parse(run.stdout) as { result: string; usage: { input_tokens: number; output_tokens: number } };
        return { text: doc.result, usage: { inputTokens: doc.usage.input_tokens, outputTokens: doc.usage.output_tokens, estimated: false } };
      } catch {
        return { text: run.stdout, usage: { estimated: true }, isError: true };
      }
    },
  };
}
