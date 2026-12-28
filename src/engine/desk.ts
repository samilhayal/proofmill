// The chat as the producer: `run --by sohbet`. The engine keeps every rule (another family's tests
// first, the lock, hidden tests, another family's review); only the writing is done by the model
// that leads the work in the chat, so no second one is paid to read the project again.
// Each round is a note in .proofmill/masa/; `proofmill done` hands the work back.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Store } from '../store/db.ts';
import { excludeFactoryDir } from '../worktree/worktree.ts';
import type { Dispatcher, DispatchResult, Worker } from './dispatch.ts';

export const DESK_AGENT = 'sohbet';
export const NOT_HANDED_BACK = 'the chat did not hand the work back in time';
const WAIT_MS = 3 * 3600_000;

const files = (repo: string, task: number) => {
  const dir = path.join(repo, '.proofmill', 'masa');
  return { dir, note: path.join(dir, `task-${task}.md`), done: path.join(dir, `task-${task}.done`) };
};

/** Every role goes to `inner` except production, which waits for the chat. */
export function deskDispatcher(inner: Dispatcher, repo: string, store: Store, o: { family?: string; say?: (line: string) => void; pollMs?: number; waitMs?: number } = {}): Dispatcher {
  const say = o.say ?? console.log;
  return {
    ...inner,
    pick: (role, opts) => (role.startsWith('produce_') ? { role, agentId: DESK_AGENT, model: 'bu sohbet', family: o.family ?? 'claude', why: 'the model in the chat writes; its tokens are not in the report' } : inner.pick(role, opts)),
    check: async (w: Worker) => (w.agentId === DESK_AGENT ? { ok: true, reason: '' } : inner.check ? inner.check(w) : { ok: true, reason: '' }),
    canResume: (w) => w.agentId === DESK_AGENT || inner.canResume?.(w) === true,
    async call(w, call, site): Promise<DispatchResult> {
      if (w.agentId !== DESK_AGENT) return inner.call(w, call, site);
      const f = files(repo, site.taskId!);
      excludeFactoryDir(repo);
      mkdirSync(f.dir, { recursive: true });
      rmSync(f.done, { force: true });
      writeFileSync(f.note, `Work folder: ${call.cwd}\nStep: ${site.stepKey}\nWhen finished: proofmill done --repo "${repo}" --task ${site.taskId} "report"\n\n${call.prompt}\n`);
      say(`MASA ${site.stepKey}: ${f.note}`);
      const until = Date.now() + (o.waitMs ?? WAIT_MS);
      try {
        while (!existsSync(f.done)) {
          if (store.task(site.taskId!).status !== 'running') return { ok: false, reason: 'the task was abandoned' };
          if (Date.now() > until) return { ok: false, reason: NOT_HANDED_BACK };
          await new Promise((r) => setTimeout(r, o.pollMs ?? 1_000));
        }
        const text = readFileSync(f.done, 'utf8');
        return { ok: true, result: { agentId: DESK_AGENT, ok: true, output: text, text, usage: { estimated: true }, durationMs: 0, exitCode: 0, timedOut: false, rateLimited: false, sessionId: DESK_AGENT, rawStdout: '', rawStderr: '' } };
      } finally {
        rmSync(f.note, { force: true });
        rmSync(f.done, { force: true });
      }
    },
  };
}

/** Hands the chat's work back to the waiting task; false when no task waits. */
export function handBack(repo: string, task: number, report: string): boolean {
  const f = files(repo, task);
  if (!existsSync(f.note)) return false;
  writeFileSync(`${f.done}.tmp`, report);
  renameSync(`${f.done}.tmp`, f.done); // the engine never reads half a report
  return true;
}
