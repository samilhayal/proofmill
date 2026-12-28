// What working code can still hide: known security holes, copied code, exports nobody uses
// Model-free, on every task, new lines only.
// A floor and not a full security scanner: it knows the patterns below and nothing else.
// "fail" goes back to the producer like a failed check; "signal" tells the reviewer where to look.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { addedLines, scanSwallowedErrors, TEST_FILE, type AddedLine } from '../review/scans.ts';

export interface Hygiene {
  fail: string[];
  signal: string[];
}

const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|cs|php|rb|sql|html)$/i;
const MAX_FILE = 400_000;

/** Holes with one obvious safe alternative, which the message names. */
const HOLES: [name: string, bad: RegExp, unless: RegExp | undefined, instead: string][] = [
  ['runs text as code', /(?<![\w.$])eval\s*\(|\bnew\s+Function\s*\(/, undefined, 'parse the data instead'],
  ['raw HTML from a value', /\.(?:inner|outer)HTML\s*\+?=(?!=)(?!\s*(?:''|""|``|'[^']*'|"[^"]*"|`[^`$]*`)\s*;?\s*$)|\.insertAdjacentHTML\s*\(|\bdocument\.write(?:ln)?\s*\(|\bdangerouslySetInnerHTML\b|\bv-html\s*=/, /sanitize|DOMPurify/i, 'set textContent or build elements, or sanitize on the same line'],
  ['SQL built from a value', /(["'`])\s*(?:select\s.+\sfrom|insert\s+into|update\s+\S+\s+set|delete\s+from)\s(?:.*\$\{|.*\1\s*\+)/i, /\bsql\s*`|Prisma\.sql/, 'pass values as query parameters'],
  ['shell command built from a value', /\b(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{|["'][^"']*["']\s*\+)|\bos\.system\s*\(\s*f["']|\bsubprocess\.\w+\(.*shell\s*=\s*True/, undefined, 'pass the arguments as a list'],
  ['certificate check off', /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED|\bverify\s*=\s*False\b/, undefined, 'keep the check on'],
  ['guessable secret', /(?:token|secret|password|passwd|otp|session_?id|api_?key)\w*\s*[:=].*\bMath\.random\s*\(/i, undefined, 'use crypto.randomUUID or crypto.getRandomValues'],
  ['row level security off', /\bdisable\s+row\s+level\s+security\b/i, undefined, 'keep it on and write a policy'],
];

const LOOK: [string, RegExp][] = [
  ['any site may call this', /Access-Control-Allow-Origin.{0,6}\*|\borigin\s*:\s*['"]\*['"]/i],
  ['weak hash', /createHash\s*\(\s*['"](?:md5|sha1)['"]|hashlib\.(?:md5|sha1)\s*\(/i],
  ['secret in browser storage', /(?:local|session)Storage\.setItem\s*\([^)]*(?:token|secret|password)/i],
  ['unencrypted address', /['"`]http:\/\/(?!localhost|127\.0\.0\.1|\[::1\]|www\.w3\.org)/i],
  ['full-access database key', /service_role/i],
  ['new table: is row level security on?', /\bcreate\s+table\b/i],
];

const COMMENT = /^\s*(?:\/\/|\*|\/\*|#|--|<!--)/;
const where = (a: AddedLine) => `${a.file}:${a.line}`;

/** Lines that must repeat, in order, before code counts as copied, and their least total length. */
const COPY_LINES = 10;
const COPY_CHARS = 250;
interface Line { n: number; text: string }
/** Lines that say something: no blanks, comments, imports or lone brackets. */
const solid = (text: string): Line[] =>
  text.split(/\r?\n/).map((l, i) => ({ n: i + 1, text: l.trim().replace(/\s+/g, ' ') })).filter((l) => /\w/.test(l.text) && !COMMENT.test(l.text) && !/^(?:import|from|export \{|export \*|use |package )/.test(l.text));

function copies(files: Map<string, string>, added: AddedLine[]): string[] {
  const isNew = new Set(added.map(where));
  const first = new Map<string, { file: string; at: number; line: number; isNew: boolean }>();
  const out: string[] = [];
  // Old code first, so a copy is reported at the new place and points at the original.
  const blocks = [...files].filter(([f]) => !TEST_FILE.test(f)).flatMap(([file, text]) => {
    const ls = solid(text);
    return ls.slice(0, Math.max(0, ls.length - COPY_LINES + 1)).map((l, i) => {
      const w = ls.slice(i, i + COPY_LINES);
      return { file, at: i, line: l.n, key: w.map((x) => x.text).join('\n'), isNew: w.every((x) => isNew.has(`${file}:${x.n}`)) };
    });
  }).filter((b) => b.key.length >= COPY_CHARS).sort((a, b) => Number(a.isNew) - Number(b.isNew));
  const until = new Map<string, number>();
  for (const b of blocks) {
    const seen = first.get(b.key);
    if (!seen) {
      first.set(b.key, b);
      continue;
    }
    if (!b.isNew || (seen.file === b.file && Math.abs(seen.at - b.at) < COPY_LINES)) continue;
    // One message per copied stretch, not one per line of it.
    if (b.at > (until.get(b.file) ?? -1)) out.push(`${b.file}:${b.line} copied code: the same ${COPY_LINES} or more lines are at ${seen.file}:${seen.line}; share one version`);
    until.set(b.file, b.at + COPY_LINES);
  }
  return out;
}

/** Files a framework or tool loads by name: their exports have no visible user. */
const LOADED = /(^|\/)(app|pages|routes|api|functions|migrations)\/|(^|\/)(index|main|middleware|instrumentation)\.\w+$|\.config\.\w+$|\.d\.ts$/;

const EXPORTED = /^\s*export\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:const|let|function\*?|class|enum|type|interface)\s+([\w$]+)/;

function unused(files: Map<string, string>, added: AddedLine[], diff: string): string[] {
  // An export that was there before and only changed or moved is not this task's to explain.
  const before = new Set(diff.split('\n').filter((l) => /^-(?!--)/.test(l)).map((l) => EXPORTED.exec(l.slice(1))?.[1]));
  const out: string[] = [];
  for (const a of added) {
    const name = EXPORTED.exec(a.text)?.[1];
    if (!name || before.has(name) || TEST_FILE.test(a.file) || LOADED.test(a.file)) continue;
    const word = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
    let uses = 0;
    for (const text of files.values()) uses += text.match(word)?.length ?? 0;
    if (uses < 2) out.push(`${where(a)} unused: nothing uses the new export "${name}"; remove it`);
  }
  return out;
}

function codeFiles(repo: string): Map<string, string> {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z'], { cwd: repo, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`cannot list files: ${r.stderr}`);
  const out = new Map<string, string>();
  for (const f of r.stdout.split('\0')) {
    const full = path.join(repo, f);
    if (CODE.test(f) && existsSync(full) && statSync(full).isFile() && statSync(full).size <= MAX_FILE) out.set(f, readFileSync(full, 'utf8'));
  }
  return out;
}

/** `diff` must be staged (or committed) in `repo`, so its files are listed by git. */
export function hygiene(repo: string, diff: string): Hygiene {
  const added = addedLines(diff).filter((a) => CODE.test(a.file));
  if (!added.length) return { fail: [], signal: [] };
  const res: Hygiene = { fail: [], signal: scanSwallowedErrors(diff).map((h) => `${h.file}:${h.line} ${h.rule}: ${h.text}`) };
  for (const a of added) {
    if (TEST_FILE.test(a.file) || COMMENT.test(a.text)) continue;
    for (const [name, bad, unless, instead] of HOLES) if (bad.test(a.text) && !unless?.test(a.text)) res.fail.push(`${where(a)} security, ${name}: ${a.text.trim().slice(0, 160)} (${instead})`);
    for (const [name, look] of LOOK) if (look.test(a.text)) res.signal.push(`${where(a)} security, ${name}: ${a.text.trim().slice(0, 160)}`);
  }
  const files = codeFiles(repo);
  res.fail.push(...copies(files, added), ...unused(files, added, diff));
  return res;
}

/**
 * Known holes in the packages that ship, from npm's own audit. Undefined when there is no npm lock
 * file; an error text when npm could not answer, which is never the same as "no holes".
 */
export function auditPackages(repo: string, run = npmAudit): { serious: string[]; error?: string } | undefined {
  if (!existsSync(path.join(repo, 'package-lock.json'))) return undefined;
  try {
    return readAudit(run(repo));
  } catch (e) {
    return { serious: [], error: (e as Error).message.slice(0, 200) };
  }
}

function npmAudit(repo: string): string {
  const win = process.platform === 'win32';
  const r = spawnSync(win ? 'cmd.exe' : 'npm', [...(win ? ['/d', '/s', '/c', 'npm'] : []), 'audit', '--omit=dev', '--json'], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  if (r.error) throw r.error;
  return r.stdout;
}

export function readAudit(json: string): { serious: string[]; error?: string } {
  const j = JSON.parse(json) as { error?: { summary?: string }; message?: string; vulnerabilities?: Record<string, { name: string; severity: string; range: string }> };
  if (!j.vulnerabilities) return { serious: [], error: (j.error?.summary || j.message || 'no answer from npm audit').slice(0, 200) };
  return { serious: Object.values(j.vulnerabilities).filter((v) => ['high', 'critical'].includes(v.severity)).map((v) => `${v.name} ${v.range} (${v.severity})`) };
}
