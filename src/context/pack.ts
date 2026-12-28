// Context pack. Built by the engine with git only: zero
// model tokens. It is the starting point for a reviewer or producer, not an access limit.

import { spawnSync } from 'node:child_process';
import { estimateTokens } from '../skills/compress.ts';
import { toolPath } from '../tools/bin.ts';
import { isSecretPath, redactSecrets } from '../security/redact.ts';
import { scrubProvenance } from '../review/provenance.ts';
import { scanSwallowedErrors } from '../review/scans.ts';

export interface PackInput {
  cwd: string;
  /** The owner's original words, passed verbatim (never a summary). */
  request: string;
  spec?: string;
  /** Diff against this ref; working tree changes are included. Default HEAD. */
  diffBase?: string;
  maxTokens?: number;
  /** Limit the pack to these paths (review in parts). */
  paths?: string[];
  /** Hide who produced the change (model names, signatures in comments). On for producer output. */
  blindProducer?: boolean;
  /** Engine findings to point the reviewer at (file:line rule: text). */
  signals?: string[];
}

export interface PackSection {
  name: string;
  text: string;
  tokens: number;
  truncated: boolean;
}

export interface ContextPack {
  text: string;
  sections: PackSection[];
  changedFiles: string[];
  symbols: string[];
  riskMarkers: string[];
  /**
   * Why the pack does not show the whole change (diff cut by the cap, untracked files past the
   * limit). Empty means complete. A review of an incomplete pack must not report success.
   */
  incomplete: string[];
}

function git(cwd: string, args: string[], okCodes: number[] = [0]): string {
  // quotePath=false: non-ASCII paths (ölçüm.ts) arrive as-is in diff headers, not octal-escaped.
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 20 * 1024 * 1024 });
  return r.status !== null && okCodes.includes(r.status) ? r.stdout : '';
}

/** Like git(), but a failed command (bad exit, buffer overflow, spawn error) is recorded. */
export function gitChecked(cwd: string, args: string[], fails: string[], label: string, okCodes: number[] = [0]): string {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 20 * 1024 * 1024 });
  if (r.status === null || !okCodes.includes(r.status)) {
    fails.push(`${label} failed${r.error ? ` (${(r.error as NodeJS.ErrnoException).code ?? r.error.message})` : r.status !== null ? ` (exit ${r.status})` : ''}`);
    return '';
  }
  return r.stdout;
}

/** The factory's own state lives in the target repo; it is never part of the change under review. */
export function isFactoryState(file: string): boolean {
  return file === '.proofmill' || file.startsWith('.proofmill/');
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_UNTRACKED = 50;

/** Resolves the diff base; a repo with no commits diffs against the empty tree. Throws on a bad ref. */
function resolveBase(cwd: string, base: string | undefined): string {
  const ref = base ?? 'HEAD';
  if (git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim()) return ref;
  if (base === undefined) return EMPTY_TREE;
  throw new Error(`context pack: diff base "${ref}" is not a commit`);
}

/** New files git does not track yet, as additions, honoring .gitignore. */
function untrackedDiff(cwd: string, paths: string[], fails: string[]): { files: string[]; secret: string[]; diff: string; omitted: number } {
  const listed = gitChecked(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...paths], fails, 'untracked listing')
    .split('\0')
    .filter(Boolean)
    .filter((f) => !isFactoryState(f));
  const secret = listed.filter(isSecretPath);
  const all = listed.filter((f) => !isSecretPath(f));
  const files = all.slice(0, MAX_UNTRACKED);
  // git diff --no-index exits 1 when the files differ, which is the normal case here.
  const diff = files.map((f) => gitChecked(cwd, ['diff', '--no-index', '--', '/dev/null', f], fails, `diff of new file ${f}`, [0, 1])).join('');
  return { files, secret, diff, omitted: all.length - files.length };
}

const SYMBOL_PATTERNS = [
  /\bfunction\s+([A-Za-z_$][\w$]*)/,
  /\bclass\s+([A-Za-z_$][\w$]*)/,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(|function)/,
  /\bdef\s+([A-Za-z_]\w*)/,
  /\b(?:interface|type)\s+([A-Za-z_$][\w$]*)/,
];

/** Names defined or redefined on changed lines of a unified diff. */
export function changedSymbols(diff: string): string[] {
  const names = new Set<string>();
  for (const line of diff.split('\n')) {
    if (!/^[+-]/.test(line) || /^(\+\+\+|---)/.test(line)) continue;
    for (const p of SYMBOL_PATTERNS) {
      const m = line.match(p);
      if (m && m[1].length > 2) names.add(m[1]);
    }
  }
  return [...names];
}

/**
 * Matches a word as a whole word or as a camelCase/snake_case part: "session", "getSession",
 * "SESSION_ID", "user_session" — but not "possession".
 */
function wordish(words: string[]): RegExp {
  const lower = words.join('|');
  const cap = words.map((w) => w[0].toUpperCase() + w.slice(1)).join('|');
  const upper = words.map((w) => w.toUpperCase()).join('|');
  return new RegExp(`(?<![A-Za-z])(${lower})(?![a-z])|(?<=[a-z])(${cap})(?![a-z])|(?<![A-Za-z])(${upper})(?![A-Za-z])`);
}

const RISK_PATTERNS: [string, RegExp][] = [
  ['auth', wordish(['auth', 'login', 'password', 'session', 'jwt', 'oauth', 'permission', 'role'])],
  ['secret', wordish(['secret', 'apiKey', 'token', 'credential'])],
  ['database', /\b(migration|alter table|drop table|delete from|transaction|rls|create policy)\b/i],
  ['payment', wordish(['payment', 'stripe', 'charge', 'refund', 'invoice', 'billing'])],
  ['destructive', /\b(rm -rf|unlink|rmSync|truncate)\b/i],
];

export function riskMarkers(diff: string): string[] {
  const added = diff.split('\n').filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l)).join('\n');
  return RISK_PATTERNS.filter(([, re]) => re.test(added)).map(([name]) => name);
}

function capped(name: string, text: string, maxTokens: number): PackSection {
  const tokens = estimateTokens(text);
  if (tokens <= maxTokens) return { name, text, tokens, truncated: false };
  const cut = text.slice(0, maxTokens * 4);
  return { name, text: cut + `\n[${name} truncated: ~${tokens - maxTokens} tokens omitted]\n`, tokens: maxTokens, truncated: true };
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
const AST_GLOBS = ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'kt', 'swift', 'rb', 'php', 'cs', 'c', 'cc', 'cpp', 'h', 'hpp', 'dart', 'scala', 'lua'].flatMap((e) => ['--globs', `*.${e}`]);

/**
 * Real call sites of a symbol via ast-grep: `s(...)` and `x.s(...)`, parsed per file language, so
 * comments, strings and look-alike words drop out. Returns [] when ast-grep is not installed or
 * finds no call (the caller then falls back to git grep, which also catches type/const uses).
 */
export function astCallSites(cwd: string, symbol: string): string[] {
  if (!IDENT.test(symbol)) return [];
  let sg: string | undefined;
  try {
    sg = toolPath('ast-grep');
  } catch {
    return []; // pin mismatch: never run it; git grep fallback
  }
  if (!sg) return [];
  const out = new Set<string>();
  for (const pattern of [`${symbol}($$$)`, `$OBJ.${symbol}($$$)`]) {
    const r = spawnSync(sg, ['run', '-p', pattern, '--json=compact', ...AST_GLOBS, '--globs', '!.proofmill/**', '.'], { cwd, encoding: 'utf8', timeout: 20_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout.trim().startsWith('[')) continue; // 1 = no match
    try {
      for (const m of JSON.parse(r.stdout) as { file: string; lines: string; range: { start: { line: number } } }[]) {
        out.add(`${m.file.replace(/\\/g, '/')}:${m.range.start.line + 1}:${m.lines.split('\n')[0].trim()}`);
      }
    } catch {
      /* malformed output: ignore, fallback covers it */
    }
  }
  return [...out].sort();
}

export function buildPack(input: PackInput): ContextPack {
  const max = input.maxTokens ?? 8000;
  const isRepo = git(input.cwd, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
  const base = isRepo ? resolveBase(input.cwd, input.diffBase) : '';
  const fails: string[] = [];
  const untracked = isRepo ? untrackedDiff(input.cwd, input.paths ?? [], fails) : { files: [], secret: [], diff: '', omitted: 0 };

  // Credential files are named but never shown: excluded from the diff by exact pathspec.
  const pathspec = input.paths?.length ? input.paths : ['.'];
  const trackedChanged = isRepo ? gitChecked(input.cwd, ['diff', '-z', '--name-only', base, '--', ...pathspec], fails, 'changed-file listing').split('\0').filter(Boolean) : [];
  const secretFiles = [...trackedChanged.filter(isSecretPath), ...untracked.secret];
  const spec = ['--', ...pathspec, ...trackedChanged.filter(isSecretPath).map((f) => `:(exclude,literal)${f}`)];
  const rawDiff = isRepo ? gitChecked(input.cwd, ['diff', base, ...spec], fails, 'diff') + untracked.diff : '';
  const red = redactSecrets(rawDiff);
  // Producer-blind review (§5d): the reviewer must not learn which model wrote the change.
  const scrub = input.blindProducer ? scrubProvenance(red.text) : { text: red.text, count: 0 };
  const diff = scrub.text;
  const changedFiles = [...trackedChanged.filter((f) => !isSecretPath(f)), ...untracked.files];
  const symbols = changedSymbols(diff).slice(0, 15);

  const callSites: string[] = [];
  for (const s of symbols) {
    const ast = astCallSites(input.cwd, s);
    const hits = (ast.length ? ast : git(input.cwd, ['grep', '-n', '-w', '-I', s]).split('\n').filter(Boolean))
      .filter((h) => !isFactoryState(h.replace(/\\/g, '/')) && !isSecretPath(h.split(':')[0]))
      .slice(0, 12);
    if (hits.length) callSites.push(`## ${s}${ast.length ? ' (calls, AST)' : ''}\n${hits.join('\n')}`);
  }

  const tracked = isRepo ? git(input.cwd, ['ls-files']).split('\n').filter(Boolean) : [];
  const tests = new Set<string>();
  for (const f of changedFiles) {
    const stem = f.split('/').pop()!.replace(/\.[^.]+$/, '').replace(/\.(test|spec)$/, '');
    if (stem.length < 3) continue;
    for (const t of tracked) {
      if (/(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.|(^|\/)test_/.test(t) && t.includes(stem)) tests.add(t);
    }
  }

  const markers = riskMarkers(diff);
  // Request and spec are never truncated: reviewers must see the original intent in full.
  const sections: PackSection[] = [
    { name: 'request', text: input.request, tokens: estimateTokens(input.request), truncated: false },
  ];
  if (input.spec) sections.push({ name: 'spec', text: input.spec, tokens: estimateTokens(input.spec), truncated: false });
  const fixed = sections.reduce((n, s) => n + s.tokens, 0);
  const left = Math.max(1000, max - fixed);
  if (diff) sections.push(capped('diff', diff, Math.floor(left * 0.7)));
  if (callSites.length) sections.push(capped('call_sites', redactSecrets(callSites.join('\n\n')).text, Math.floor(left * 0.25)));
  if (tests.size) sections.push(capped('related_tests', [...tests].join('\n'), Math.floor(left * 0.05)));
  if (markers.length) sections.push({ name: 'risk_markers', text: markers.join(', '), tokens: 5, truncated: false });
  // Engine scan hits (swallowed errors, embedded expected values, scope): where to look first.
  const signals = [...scanSwallowedErrors(diff).map((h) => `${h.file}:${h.line} ${h.rule}: ${h.text}`), ...(input.signals ?? [])];
  if (signals.length) sections.push(capped('signals', signals.join('\n'), 600));

  // The request is passed byte-for-byte; other sections may be trimmed.
  const incomplete: string[] = [...fails];
  if (sections.find((s) => s.name === 'diff')?.truncated) incomplete.push('diff cut by the token cap');
  if (untracked.omitted > 0) incomplete.push(`${untracked.omitted} untracked files past the ${MAX_UNTRACKED}-file limit`);
  if (secretFiles.length) incomplete.push(`credential files changed but not shown: ${secretFiles.join(', ')}`);
  if (red.count) sections.push({ name: 'redactions', text: `${red.count} secret-looking values in the diff were replaced by [REDACTED]`, tokens: 15, truncated: false });
  // The reviewer is told what it cannot see.
  if (incomplete.length) sections.push({ name: 'incomplete', text: incomplete.join('\n'), tokens: estimateTokens(incomplete.join('\n')), truncated: false });
  const text = sections.map((s) => `<${s.name}>\n${s.name === 'request' ? s.text : s.text.trimEnd()}\n</${s.name}>`).join('\n\n');
  return { text, sections, changedFiles, symbols, riskMarkers: markers, incomplete };
}
