// Dependency gate. Models name packages that do not exist (~20% of
// samples in one study), and attackers register those names. Every dependency a change adds is
// looked up in its registry before anything installs it:
// - not found → blocks (a hallucinated or typo'd name),
// - very new or barely used → the owner decides,
// - lookup failed → the owner decides (never "probably fine").
// Only package names leave the machine, sent to the public registry.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type Ecosystem = 'npm' | 'pypi';

export interface NewDependency {
  ecosystem: Ecosystem;
  name: string;
  spec: string;
  file: string;
  /** Set when the name existed before and only its version or source changed. */
  previousSpec?: string;
}

export interface PackageInfo {
  exists: boolean;
  /** Days since the package was first published. */
  ageDays?: number;
  weeklyDownloads?: number;
  error?: string;
}

export interface DepVerdict {
  dep: NewDependency;
  info: PackageInfo;
  decision: 'ok' | 'block' | 'ask';
  reason: string;
}

export const MIN_AGE_DAYS = 30;
export const MIN_WEEKLY_DOWNLOADS = 500;

const NPM_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

function showAt(repo: string, base: string, file: string): string | undefined {
  const r = spawnSync('git', ['show', `${base}:${file}`], { cwd: repo, encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout : undefined;
}

function npmDeps(text: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!text) return out;
  const pkg = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
  for (const f of NPM_FIELDS) for (const [n, v] of Object.entries(pkg[f] ?? {})) out.set(n, v);
  return out;
}

/** requirements*.txt names (PEP 508 head); -r/-e/URLs skipped. */
function pyDeps(text: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of (text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line || line.startsWith('-') || /:\/\//.test(line)) continue;
    const m = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*(.*)$/);
    if (m) out.set(m[1].toLowerCase().replace(/[._]+/g, '-'), m[3].trim());
  }
  return out;
}

function listed(repo: string, patterns: string[]): string[] {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...patterns], { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`dependency check cannot list manifests: ${r.stderr}`);
  return r.stdout.split('\0').filter((f) => f && !/(^|\/)node_modules\//.test(f) && existsSync(path.join(repo, f)));
}

/**
 * Dependencies added at any manifest (root and workspaces, package.json and requirements*.txt)
 * since `base`, plus existing names whose spec changed (a registry version switched to a git URL
 * or local path, or an alias pointed at another package).
 */
export function newDependencies(repo: string, base = 'HEAD'): NewDependency[] {
  const out: NewDependency[] = [];
  for (const pkg of listed(repo, ['package.json', '**/package.json'])) {
    const before = npmDeps(showAt(repo, base, pkg));
    for (const [name, spec] of npmDeps(readFileSync(path.join(repo, pkg), 'utf8'))) {
      const prev = before.get(name);
      if (prev === undefined) out.push({ ecosystem: 'npm', name, spec, file: pkg });
      else if (prev !== spec && (nonRegistrySpec(spec) || aliasTarget(spec) !== aliasTarget(prev))) out.push({ ecosystem: 'npm', name, spec, file: pkg, previousSpec: prev });
    }
  }
  const reqFiles = listed(repo, ['requirements*.txt', '**/requirements*.txt']);
  for (const f of reqFiles) {
    const before = pyDeps(showAt(repo, base, f));
    for (const [name, spec] of pyDeps(readFileSync(path.join(repo, f), 'utf8'))) {
      if (!before.has(name)) out.push({ ecosystem: 'pypi', name, spec, file: f });
    }
  }
  return out;
}

/** "npm:real-name@^1" installs real-name under another key: the lookup must use the target. */
function aliasTarget(spec: string): string | undefined {
  const m = spec.match(/^npm:((?:@[^/@]+\/)?[^@]+)/);
  return m?.[1];
}

/** Local or VCS specs are not registry packages; they need a human look, not a lookup. */
function nonRegistrySpec(spec: string): boolean {
  return /^(file:|link:|git\+|git:|github:|https?:|workspace:|portal:)|^[\w.-]+\/[\w.-]+(#.*)?$/.test(spec);
}

const NPM_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

export type Fetch = (url: string) => Promise<{ status: number; json(): Promise<unknown> }>;

const defaultFetch: Fetch = (url) => fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });

export async function lookupPackage(eco: Ecosystem, name: string, f: Fetch = defaultFetch, now = Date.now()): Promise<PackageInfo> {
  try {
    if (eco === 'npm') {
      if (!NPM_NAME.test(name)) return { exists: false, error: 'not a valid npm package name' };
      const enc = name.replace('/', '%2F');
      const r = await f(`https://registry.npmjs.org/${enc}`);
      if (r.status === 404) return { exists: false };
      if (r.status !== 200) return { exists: false, error: `registry answered ${r.status}` };
      const doc = (await r.json()) as { time?: { created?: string } };
      const created = doc.time?.created ? Date.parse(doc.time.created) : NaN;
      const d = await f(`https://api.npmjs.org/downloads/point/last-week/${name}`);
      const dl = d.status === 200 ? ((await d.json()) as { downloads?: number }).downloads : undefined;
      // npm always has download counts; a missing one is a failed lookup, not "unknown".
      if (typeof dl !== 'number') return { exists: true, error: `download count unavailable (${d.status})` };
      return { exists: true, ageDays: Number.isNaN(created) ? undefined : Math.floor((now - created) / 86_400_000), weeklyDownloads: dl };
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return { exists: false, error: 'not a valid PyPI name' };
    const r = await f(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
    if (r.status === 404) return { exists: false };
    if (r.status !== 200) return { exists: false, error: `registry answered ${r.status}` };
    const doc = (await r.json()) as { releases?: Record<string, { upload_time_iso_8601?: string }[]> };
    const times = Object.values(doc.releases ?? {}).flat().map((x) => Date.parse(x.upload_time_iso_8601 ?? '')).filter((t) => !Number.isNaN(t));
    const first = times.length ? Math.min(...times) : NaN;
    return { exists: true, ageDays: Number.isNaN(first) ? undefined : Math.floor((now - first) / 86_400_000) };
  } catch (e) {
    return { exists: false, error: `lookup failed: ${(e as Error).message}` };
  }
}

export function judge(dep: NewDependency, info: PackageInfo): DepVerdict {
  if (info.error) return { dep, info, decision: 'ask', reason: info.error };
  if (!info.exists) return { dep, info, decision: 'block', reason: `${dep.name} does not exist in ${dep.ecosystem}: hallucinated or misspelled` };
  if (info.ageDays === undefined) return { dep, info, decision: 'ask', reason: 'publish date unknown' };
  if (info.ageDays < MIN_AGE_DAYS) return { dep, info, decision: 'ask', reason: `first published ${info.ageDays} days ago` };
  if (info.weeklyDownloads !== undefined && info.weeklyDownloads < MIN_WEEKLY_DOWNLOADS) {
    return { dep, info, decision: 'ask', reason: `${info.weeklyDownloads} downloads last week` };
  }
  return { dep, info, decision: 'ok', reason: 'exists, established' };
}

export async function checkNewDependencies(repo: string, base = 'HEAD', f: Fetch = defaultFetch, now = Date.now()): Promise<DepVerdict[]> {
  const out: DepVerdict[] = [];
  for (const dep of newDependencies(repo, base)) {
    if (nonRegistrySpec(dep.spec)) {
      out.push({ dep, info: { exists: false }, decision: 'ask', reason: `not from the registry (${dep.spec})` });
      continue;
    }
    const target = dep.ecosystem === 'npm' ? (aliasTarget(dep.spec) ?? dep.name) : dep.name;
    const v = judge(dep, await lookupPackage(dep.ecosystem, target, f, now));
    if (target !== dep.name && v.decision === 'ok') v.reason = `alias of ${target}: ${v.reason}`;
    out.push(v);
  }
  return out;
}
