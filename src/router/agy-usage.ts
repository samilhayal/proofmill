// Reads Antigravity quota from `agy usage`. Output is tab-separated:
// <pool>\t<window>\t<percent>%\t<reset ISO time, optional>

import { spawnSync } from 'node:child_process';
import type { AccountLimits, LimitWindow } from '../agents/types.ts';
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

/** The Gemini pool in the shape every account is compared in; a window without a reset time has not been used. */
export function agyLimits(rows: QuotaWindow[]): AccountLimits | undefined {
  const win = (name: RegExp, windowMinutes: number): LimitWindow | undefined => {
    const r = rows.find((x) => /gemini/i.test(x.pool) && name.test(x.window));
    if (!r) return undefined;
    const at = r.resetsAt ? Date.parse(r.resetsAt) / 1000 : Date.now() / 1000 + windowMinutes * 60;
    return Number.isFinite(at) ? { usedPercent: Math.round(100 - r.remainingPct), windowMinutes, resetsAt: at } : undefined;
  };
  const [primary, secondary] = [win(/five|5/i, 300), win(/week/i, 10_080)];
  return primary || secondary ? { ...(primary ? { primary } : {}), ...(secondary ? { secondary } : {}) } : undefined;
}

export function readAgyUsage(): QuotaWindow[] {
  const l = resolveLauncher('agy');
  const r = spawnSync(l.command, [...l.prefix, 'usage'], { encoding: 'utf8', env: buildAgentEnv(), timeout: 60_000, windowsHide: true });
  return parseAgyUsage(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
}
