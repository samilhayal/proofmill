// Engine-side helper binary (ast-grep). The engine runs them itself; workers never get
// them as tools. Each exe is pinned by sha256 in config/tools.json and checked before use, so a
// swapped binary is refused instead of run.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface ToolSpec {
  version: string;
  repo: string;
  asset: string;
  assetSha256: string;
  exe: string;
  exeSha256: string;
  license: string;
}

export type ToolName = 'ast-grep';

export function loadTools(file = path.join(ROOT, 'config', 'tools.json')): Record<string, ToolSpec> {
  return (JSON.parse(readFileSync(file, 'utf8')) as { tools: Record<string, ToolSpec> }).tools;
}

/**
 * Hashed on every call (a few ms), so a binary swapped mid-run is caught at its next use.
 * Path of a pinned helper, or undefined when it is missing (callers fall back to git grep / raw
 * output). Throws when the file exists but its hash differs from the pin.
 */
export function toolPath(name: ToolName, binDir = path.join(ROOT, 'tools', 'bin'), tools = loadTools()): string | undefined {
  const spec = tools[name];
  if (!spec) throw new Error(`unknown tool ${name}`);
  const p = path.join(binDir, spec.exe);
  if (!existsSync(p)) return undefined;
  const hash = createHash('sha256').update(readFileSync(p)).digest('hex');
  if (hash !== spec.exeSha256) {
    throw new Error(`${name}: ${p} sha256 ${hash} does not match the pin in config/tools.json; refusing to run it`);
  }
  return p;
}
