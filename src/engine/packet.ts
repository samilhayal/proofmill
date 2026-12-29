// One question answered from its prompt, in an empty throwaway folder: the agent cannot wander
// through a live project, and nothing else changing there can spoil its answer.

import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { JsonSchema } from '../agents/types.ts';
import type { CallSite, DispatchResult, Dispatcher, Worker } from './dispatch.ts';

export interface Packet {
  prompt: string;
  /** Absent: the answer is free text. */
  schema?: JsonSchema;
  timeoutMs: number;
  /** Research only: the agent may search and read the web, within this many tool uses. */
  webUses?: number;
  /** Pictures to look at; copied into the folder under these names. */
  images?: { file: string; name: string }[];
  /** The answer is pictures, drawn by the account's own tool. */
  draw?: boolean;
}

export async function packetWork(d: Dispatcher, w: Worker, p: Packet, site: CallSite): Promise<DispatchResult> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-packet-'));
  try {
    const images = (p.images ?? []).map((i) => {
      const to = path.join(dir, path.basename(i.name));
      copyFileSync(i.file, to);
      return to;
    });
    const web = p.webUses !== undefined;
    return await d.call(w, {
      prompt: p.prompt,
      cwd: dir,
      disposableCwd: true,
      mode: 'read',
      ...(p.schema ? { schema: p.schema } : {}),
      ...(p.draw ? { draw: true } : {}),
      timeoutMs: p.timeoutMs,
      toolFree: !web && !images.length,
      web,
      maxToolCalls: web ? p.webUses : images.length + 2,
      ...(images.length ? { images } : {}),
    }, site);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
}
