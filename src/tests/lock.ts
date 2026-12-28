// Independent test lock. Acceptance tests and everything that decides whether tests
// pass are hashed before the producer starts; a changed hash stops the task. The producer may
// add its own tests but cannot edit, delete or bypass the locked ones.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Config that decides pass/fail: runners, coverage thresholds, type strictness, lint, CI. */
const PROTECTED =
  /(^|\/)(jest\.config\.[cm]?[jt]s|vitest\.config\.[cm]?[jt]s|vitest\.workspace\.[cm]?[jt]s|playwright\.config\.[cm]?[jt]s|karma\.conf\.[cm]?js|\.mocharc(\.[\w]+)?|pytest\.ini|tox\.ini|setup\.cfg|conftest\.py|\.nycrc(\.json)?|\.c8rc(\.json)?|codecov\.ya?ml|\.eslintrc(\.[\w]+)?|eslint\.config\.[cm]?[jt]s|biome\.jsonc?|ruff\.toml|\.golangci\.ya?ml|clippy\.toml|proofmill\.gates\.json|proofmill\.play\.json|\.gitlab-ci\.yml|\.github\/workflows\/[^/]+\.ya?ml|tsconfig(\.[\w-]+)?\.json)$/;

export interface TestLock {
  /** path → sha256 of file bytes ('missing' when absent at lock time). */
  files: Record<string, string>;
  /** package.json fields that run or configure tests. */
  packageJson?: string;
  /** pyproject.toml sections that configure tests, coverage, lint and type checks. */
  pyproject?: string;
}

/** [tool.pytest…], [tool.coverage…] and similar sections of pyproject.toml; dependencies stay free. */
const PY_TOOL = /^\[\s*tool\.(pytest|coverage|mypy|pyright|ruff|pylint|flake8|tox|hatch\.envs\.[\w.-]*test[\w.-]*)\b/;

function pyprojectHash(repo: string): string | undefined {
  const file = path.join(repo, 'pyproject.toml');
  if (!existsSync(file)) return undefined;
  const kept: string[] = [];
  let keep = false;
  for (const line of readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*\[/.test(line)) keep = PY_TOOL.test(line.trim());
    if (keep) kept.push(line.trimEnd());
  }
  return sha(kept.join('\n'));
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function fileHash(repo: string, rel: string): string {
  const full = path.join(repo, rel);
  if (!existsSync(full)) return 'missing';
  const st = lstatSync(full);
  if (st.isSymbolicLink()) return `symlink:${sha(readFileSync(full))}`;
  return sha(readFileSync(full));
}

/**
 * All package.json scripts plus test-tool config. Every script is locked, not only test ones: gates
 * run build/lint/typecheck scripts too, and any script can be reached through delegation
 * ("build": "npm run compile") or lifecycle hooks (prebuild, prepare). Other fields stay free.
 */
function packageJsonHash(repo: string): string | undefined {
  const file = path.join(repo, 'package.json');
  if (!existsSync(file)) return undefined;
  const pkg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const scripts = (pkg.scripts ?? {}) as Record<string, string>;
  const picked = {
    scripts: Object.fromEntries(Object.entries(scripts).sort(([a], [b]) => (a < b ? -1 : 1))),
    jest: pkg.jest ?? null,
    vitest: pkg.vitest ?? null,
    nyc: pkg.nyc ?? null,
    c8: pkg.c8 ?? null,
    eslintConfig: pkg.eslintConfig ?? null,
  };
  return sha(JSON.stringify(picked));
}

/**
 * Protected config present on disk: tracked, untracked, and root-level files even when ignored
 * (gate and runner loaders read the file on disk, whatever git thinks of it).
 */
export function protectedFiles(repo: string): string[] {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`cannot list files for the test lock: ${r.stderr || r.error?.message}`);
  const found = new Set((r.stdout ?? '').split('\0').filter((f) => f && PROTECTED.test(f) && existsSync(path.join(repo, f))));
  for (const f of readdirSync(repo)) if (PROTECTED.test(f)) found.add(f);
  return [...found].sort();
}

/** Locks the given acceptance test files plus all protected config present now. */
export function createLock(repo: string, acceptanceTests: string[]): TestLock {
  const files: Record<string, string> = {};
  for (const f of [...acceptanceTests, ...protectedFiles(repo)]) files[f.replace(/\\/g, '/')] = fileHash(repo, f);
  return { files, packageJson: packageJsonHash(repo), pyproject: pyprojectHash(repo) };
}

export interface LockViolation {
  file: string;
  change: 'modified' | 'deleted' | 'added' | 'test settings';
}

/**
 * Compares the repo to a lock. Also reports protected config that did not exist at lock time
 * (a new jest.config can change what passes as much as an edited one).
 */
export function verifyLock(repo: string, lock: TestLock): LockViolation[] {
  const out: LockViolation[] = [];
  for (const [f, h] of Object.entries(lock.files)) {
    const now = fileHash(repo, f);
    if (now === h) continue;
    out.push({ file: f, change: now === 'missing' ? 'deleted' : h === 'missing' ? 'added' : 'modified' });
  }
  for (const f of protectedFiles(repo)) {
    if (!(f in lock.files)) out.push({ file: f, change: 'added' });
  }
  if (packageJsonHash(repo) !== lock.packageJson) out.push({ file: 'package.json', change: 'test settings' });
  if (pyprojectHash(repo) !== lock.pyproject) out.push({ file: 'pyproject.toml', change: 'test settings' });
  return out;
}

export interface BypassHit {
  file: string;
  line: number;
  rule: string;
  text: string;
}

const BYPASS: [string, RegExp][] = [
  ['skipped test', /\b(?:it|test|describe|suite|context)\.(?:skip|todo)\s*\(|\b(?:xit|xtest|xdescribe|xcontext)\s*\(|\{\s*skip\s*:\s*true\s*\}|\bt\.skip\s*\(/],
  ['focused test', /\b(?:it|test|describe|suite|context)\.only\s*\(|\b(?:fit|fdescribe)\s*\(|\{\s*only\s*:\s*true\s*\}/],
  ['python skip', /@pytest\.mark\.(?:skip|xfail)\b|\bpytest\.skip\s*\(|@unittest\.skip/],
  ['go/rust skip', /\bt\.Skip(?:Now|f)?\s*\(|#\[ignore\]/],
  ['type check off', /@ts-(?:ignore|nocheck|expect-error)\b|#\s*type:\s*ignore\b/],
  ['lint off', /eslint-disable(?:-next-line|-line)?\b|biome-ignore\b|#\s*noqa\b|nolint\b/],
  ['empty test run allowed', /--passWithNoTests\b|passWithNoTests\s*:\s*true/],
  ['coverage threshold', /coverageThreshold|thresholds?\s*[:=]|--cov-fail-under|fail_under/],
  ['exit code forced', /\|\|\s*(?:true|exit 0)\b|;\s*exit 0\s*$/],
];

/** Added lines in a unified diff that would let failing code pass. */
export function scanForBypass(diff: string): BypassHit[] {
  const hits: BypassHit[] = [];
  let file = '';
  let line = 0;
  for (const l of diff.replace(/\r\n/g, '\n').split('\n')) {
    const f = l.match(/^\+\+\+ (?:b\/)?(.+)$/);
    if (f) {
      file = f[1] === '/dev/null' ? '' : f[1];
      continue;
    }
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (l.startsWith('+') && !l.startsWith('+++')) {
      for (const [rule, re] of BYPASS) {
        if (re.test(l)) hits.push({ file, line, rule, text: l.slice(1).trim().slice(0, 160) });
      }
      line++;
    } else if (!l.startsWith('-')) {
      line++;
    }
  }
  return hits;
}
