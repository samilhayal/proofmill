// Finds how to start each CLI without a shell. On Windows, npm installs .cmd/.ps1 shims that
// Node cannot spawn safely without shell:true, so npm-installed CLIs are started from their own file.

import { existsSync } from 'node:fs';
import path from 'node:path';

export interface Launcher {
  command: string;
  /** Arguments that come before the CLI's own arguments (e.g. the entry script). */
  prefix: string[];
}

/** Where npm puts the real program, next to the shim. */
const NPM_ENTRIES: Record<string, string[]> = {
  codex: ['@openai', 'codex', 'bin', 'codex.js'],
  claude: ['@anthropic-ai', 'claude-code', 'bin', 'claude.exe'],
};

export function findOnPath(names: string[]): string | undefined {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return undefined;
}

export function resolveLauncher(cli: string): Launcher {
  const isWin = process.platform === 'win32';
  if (isWin && NPM_ENTRIES[cli]) {
    const shim = findOnPath([`${cli}.cmd`]);
    const roots = [process.env.APPDATA && path.join(process.env.APPDATA, 'npm'), shim && path.dirname(shim)].filter(Boolean) as string[];
    for (const root of roots) {
      const entry = path.join(root, 'node_modules', ...NPM_ENTRIES[cli]);
      if (existsSync(entry)) return entry.endsWith('.js') ? { command: process.execPath, prefix: [entry] } : { command: entry, prefix: [] };
    }
  }
  const exe = findOnPath(isWin ? [`${cli}.exe`] : [cli]);
  if (exe) return { command: exe, prefix: [] };
  throw new Error(`CLI not found: ${cli}`);
}
