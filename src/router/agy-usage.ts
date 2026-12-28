// Reads Antigravity quota from `agy usage`. Output is tab-separated:
// <pool>\t<window>\t<percent>%\t<reset ISO time, optional>

import { spawnSync } from 'node:child_process';
import { resolveLauncher } from '../agents/resolve.ts';
import { buildAgentEnv } from '../security/env.ts';

export interface QuotaWindow {
  pool: string;
  window: string;
  remainingPct: number;
  resetsAt?: string;
}

export function parseAgyUsage(text: string): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const pct = cols[2].match(/^(\d+(?:\.\d+)?)%$/);
    if (!pct) continue;
    out.push({ pool: cols[0], window: cols[1], remainingPct: Number(pct[1]), resetsAt: cols[3] || undefined });
  }
  return out;
}

export function readAgyUsage(): QuotaWindow[] {
  const l = resolveLauncher('agy');
  const r = spawnSync(l.command, [...l.prefix, 'usage'], { encoding: 'utf8', env: buildAgentEnv(), timeout: 60_000, windowsHide: true });
  return parseAgyUsage(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
}
