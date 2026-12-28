// Keeps secrets out of prompts. Two layers:
// 1. Paths: files that conventionally hold credentials never enter a pack (their change is
//    reported by name only, and the pack is marked incomplete).
// 2. Content: known credential shapes in any text sent to a model are replaced by a marker.
//    Detection is gitleaks (hundreds of maintained rules) when installed, plus the short list
//    below, which stays as the floor: gitleaks deliberately passes over values that look like
//    examples (AKIA…EXAMPLE), and a machine without gitleaks still gets this much.
// Neither layer is a guarantee; both run on every pack and repo map.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** .env, keys, keystores, credential files. `.env.example` / `.sample` / `.template` stay readable. */
const SECRET_PATH =
  /(^|\/)(\.env(?!\.(example|sample|template|dist)$)(\.[\w.-]+)?|[^/]*\.(pem|key|p12|pfx|jks|keystore|ppk)|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(json|ya?ml|toml|env)|\.npmrc|\.pypirc|\.netrc|\.git-credentials|auth\.json|service[-_]?account[^/]*\.json|google-services\.json|GoogleService-Info\.plist)$/i;

export function isSecretPath(file: string): boolean {
  return SECRET_PATH.test(file.replace(/\\/g, '/'));
}

const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED private key]'],
  [/\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{16,}\b/g, '[REDACTED stripe key]'],
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g, '[REDACTED api key]'],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, '[REDACTED github token]'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED aws key]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED slack token]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED google key]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED jwt]'],
  [/\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s:@/]+:[^\s@/]+@/gi, '$1://[REDACTED]@'],
];

/** `password = "…"`, `apiKey: '…'`, `SECRET_TOKEN="…"`: keeps the name, drops the value. */
const ASSIGNED = /\b((?:[A-Za-z_][\w-]*)?(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret)[\w-]*)(\s*[:=]\s*)(['"`])(?!\[REDACTED)([^'"`\n]{8,})\3/gi;

let bin: string | null | undefined;

/** PROOFMILL_GITLEAKS (a path, or "off"), else ~/.proofmill/bin, else PATH; null when none runs. */
export function gitleaksBin(): string | null {
  if (bin !== undefined) return bin;
  const env = process.env.PROOFMILL_GITLEAKS;
  if (env === 'off') return (bin = null);
  const own = path.join(os.homedir(), '.proofmill', 'bin', process.platform === 'win32' ? 'gitleaks.exe' : 'gitleaks');
  const runs = (c: string) => spawnSync(c, ['version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true }).status === 0;
  if (env && runs(env)) return (bin = env);
  if (existsSync(own)) return (bin = own); // no trial run: a broken one fails the scan itself
  return (bin = runs('gitleaks') ? 'gitleaks' : null);
}

export interface Leak {
  rule: string;
  secret: string;
  line: number;
}

/** Starting gitleaks costs about a second, and a task scans the same tree and map many times. */
const scanned = new Map<string, Leak[]>();

/** gitleaks findings in a text; [] without gitleaks. Throws when gitleaks runs but fails. */
export function gitleaksScan(text: string): Leak[] {
  const g = gitleaksBin();
  if (!g || !text) return [];
  const key = createHash('sha256').update(text).digest('hex');
  const known = scanned.get(key);
  if (known) return known;
  const r = spawnSync(g, ['stdin', '--no-banner', '--report-format', 'json', '--report-path', '-', '--exit-code', '0', '--log-level', 'error'], {
    input: text, encoding: 'utf8', timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) throw new Error(`gitleaks failed: ${r.error?.message ?? (r.stderr || `exit ${r.status}`).trim()}`);
  const found = JSON.parse(r.stdout.trim() || '[]') as { RuleID: string; Secret: string; StartLine: number }[];
  const leaks = found.filter((f) => f.Secret && f.Secret.length >= 8).map((f) => ({ rule: f.RuleID, secret: f.Secret, line: f.StartLine }));
  scanned.set(key, leaks);
  return leaks;
}

/**
 * Credentials in a text replaced by markers. A failing gitleaks run marks the whole text, since
 * what it would have found is unknown.
 */
export function redactSecrets(text: string): { text: string; count: number } {
  // The built-in list runs first, on the original text, so a partial gitleaks match can never
  // hide an assignment from it; gitleaks then sees what is left.
  const known = redactKnown(text);
  let leaks: Leak[];
  try {
    leaks = gitleaksScan(known.text);
  } catch {
    return { text: '[REDACTED: secret scan failed]', count: known.count + 1 };
  }
  let out = known.text;
  let count = known.count;
  for (const l of [...leaks].sort((a, b) => b.secret.length - a.secret.length)) {
    if (!out.includes(l.secret)) continue;
    out = out.split(l.secret).join(`[REDACTED ${l.rule}]`);
    count++;
  }
  return { text: out, count };
}

/** The built-in list alone: fast, no process. */
export function redactKnown(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const [re, marker] of PATTERNS) {
    out = out.replace(re, (...m) => {
      count++;
      return marker.replace('$1', String(m[1] ?? ''));
    });
  }
  out = out.replace(ASSIGNED, (_all, name: string, sep: string, q: string) => {
    count++;
    return `${name}${sep}${q}[REDACTED]${q}`;
  });
  return { text: out, count };
}
