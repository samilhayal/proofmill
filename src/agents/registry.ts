// The accounts the factory may use: the ones chosen in `proofmill setup`.
// Not here: the gemini CLI (Google dropped that client for individual accounts).

import os from 'node:os';
import path from 'node:path';
import { hasSettings, readSettings, type Account } from '../setup/settings.ts';
import { agyAdapter } from './agy.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import type { AgentAdapter } from './types.ts';

const BEFORE_SETUP: Account[] = [{ id: 'claude', cli: 'claude' }, { id: 'codex', cli: 'codex' }, { id: 'agy', cli: 'agy' }];

export const adapterOf = (a: Account): AgentAdapter =>
  a.cli === 'claude' ? claudeAdapter() : a.cli === 'agy' ? agyAdapter() : codexAdapter(a.id, a.home ?? path.join(os.homedir(), '.codex'));

export function defaultAgents(accounts: Account[] = hasSettings() ? readSettings().accounts : BEFORE_SETUP): AgentAdapter[] {
  return accounts.map(adapterOf);
}

export function getAgent(id: string, agents = defaultAgents()): AgentAdapter {
  const found = agents.find((a) => a.id === id);
  if (!found) throw new Error(`unknown agent: ${id}`);
  return found;
}
