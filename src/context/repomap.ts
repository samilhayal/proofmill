// Repo map: a compact index of every tracked source file's top-level signatures with line
// numbers. Built by the engine from git + regex, zero model tokens. A worker reads the map and
// the pack instead of opening files one by one (each opened file is re-sent on every turn).

import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { estimateTokens } from '../skills/compress.ts';
import { redactSecrets } from '../security/redact.ts';

const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|dart|rb|php|cs|sql)$/;
const MAX_FILE_BYTES = 300_000;

const SIGNATURE = [
  /^\s*export\s+(default\s+)?(async\s+)?(function|class|interface|type|enum|const|let|abstract\s+class)\b/,
  /^\s*(async\s+)?function\s+[A-Za-z_$]/,
  /^\s*(abstract\s+)?class\s+[A-Za-z_$]/,
  /^\s*(interface|type)\s+[A-Za-z_$][\w$]*\s*[=<{]/,
  /^\s*(async\s+)?def\s+\w+|^class\s+\w+/, // python
  /^\s*func\s+(\([^)]*\)\s*)?\w+/, // go
  /^\s*(pub\s+)?(fn|struct|enum|trait|impl)\s+[A-Za-z_]/, // rust
  /^\s*create\s+(or\s+replace\s+)?(table|function|view|policy|trigger)\b/i, // sql
];

/** Methods inside a class body (indented, name followed by parens), JS/TS style. */
const METHOD = /^\s{2,4}(public\s+|private\s+|protected\s+|static\s+|async\s+|readonly\s+)*[A-Za-z_$][\w$]*\s*(<[^>]*>)?\([^)]*\)?\s*[:{]/;
const NOT_METHOD = /^\s*(if|for|while|switch|catch|return|function)\b/;

export interface FileMap {
  file: string;
  lines: string[];
}

/** `export const KEY = 'value'` → `export const KEY`: the map carries names, never values. */
export function dropInitializer(line: string): string {
  // Variables, including destructuring: cut at the first assignment "=" (not =>, ==, <=, >=, !=).
  const v = line.match(/^((?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+.*?)(?<![=!<>])=(?![=>])/);
  if (v) return v[1].trimEnd();
  // Parameter defaults: f(token = 'abc', n = 5) → f(token, n). Literal and simple defaults only.
  return line.replace(/\s*(?<![=!<>])=(?![=>])\s*(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`|[^,()]+?)(?=\s*[,)])/g, '');
}

const SHAPE = /^\s*(export\s+)?(declare\s+)?(interface\s+\w|type\s+\w[^=]*=|enum\s+\w|const\s+enum\s+\w)/;
const MAX_SHAPE_LINES = 24;

/**
 * Lines of an interface, type or enum after its first one. A name without its fields made a test
 * writer invent fields that did not exist (2026-12-28), so data shapes are shown whole.
 */
function shapeBody(lines: string[], start: number): string[] {
  const depth = (s: string) => (s.match(/[{([]/g)?.length ?? 0) - (s.match(/[})\]]/g)?.length ?? 0);
  let open = depth(lines[start]);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length && out.length < MAX_SHAPE_LINES; i++) {
    const line = lines[i];
    if (open <= 0 && !/^\s*[|&]/.test(line)) break;
    open += depth(line);
    const t = line.replace(/\/\/.*$/, '').trim();
    if (t && !/^(\/?\*|\*\/)/.test(t)) out.push(t.slice(0, 140));
  }
  return out;
}

export function signaturesOf(source: string): string[] {
  const out: string[] = [];
  const lines = source.split(/\r?\n/);
  let inClass = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (SIGNATURE.some((re) => re.test(line))) {
      out.push(`${i + 1}: ${dropInitializer(line.trim()).replace(/\s*\{\s*$/, '').slice(0, 160)}`);
      if (SHAPE.test(line)) out.push(...shapeBody(lines, i).map((l) => `    ${l}`));
      inClass = /\bclass\b/.test(line);
      continue;
    }
    if (inClass && METHOD.test(line) && !NOT_METHOD.test(line)) {
      out.push(`${i + 1}:   ${line.trim().replace(/\s*\{\s*$/, '').slice(0, 140)}`);
    }
    if (/^\}/.test(line)) inClass = false;
  }
  return out;
}

export interface RepoMapOptions {
  cwd: string;
  /** Files to rank first (changed files, then files that mention changed symbols). */
  priority?: string[];
  maxTokens?: number;
}

export function buildRepoMap(o: RepoMapOptions): { text: string; files: number; truncated: boolean } {
  const max = o.maxTokens ?? 3000;
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: o.cwd, encoding: 'utf8', windowsHide: true });
  const all = (r.status === 0 ? r.stdout : '').split('\0').filter((f) => SOURCE_EXT.test(f) && !f.startsWith('.proofmill/'));
  const prio = new Set(o.priority ?? []);
  const ordered = [...all.filter((f) => prio.has(f)), ...all.filter((f) => !prio.has(f)).sort()];

  const parts: string[] = [];
  let used = 0;
  let files = 0;
  let truncated = false;
  const root = realpathSync(o.cwd);
  for (const f of ordered) {
    const full = path.join(o.cwd, f);
    let src: string;
    try {
      // A symlink (or a path that resolves outside the repo) could carry outside files into a prompt.
      const st = lstatSync(full);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      const real = realpathSync(full);
      if (real !== root && !real.startsWith(root + path.sep)) continue;
      src = readFileSync(real, 'utf8');
    } catch {
      continue;
    }
    const sigs = signaturesOf(src);
    const block = sigs.length ? `${f}\n${sigs.map((s) => '  ' + s).join('\n')}\n` : `${f}\n`;
    const t = estimateTokens(block);
    if (used + t > max) {
      truncated = true;
      // Still list the file name so the worker knows it exists.
      const nameOnly = `${f} (…)\n`;
      if (used + estimateTokens(nameOnly) > max) break;
      parts.push(nameOnly);
      used += estimateTokens(nameOnly);
      continue;
    }
    parts.push(block);
    used += t;
    files++;
  }
  return { text: redactSecrets(parts.join('')).text, files, truncated };
}
