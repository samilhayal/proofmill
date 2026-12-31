// The signs by which people tell a screen nobody designed: purple gradients, cards in cards, grey text on
// colour, tiny type. A helper program (Impeccable's detector) finds them by fixed rules in the running
// page, so it costs no tokens. It is optional: without it the robot works as before and says so.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCAN_MS = 20_000;

interface Pin { version: string; license: string; packages: Record<string, string> }
const pin = (): Pin => (JSON.parse(readFileSync(path.join(ROOT, 'config', 'tools.json'), 'utf8')) as { npm: { impeccable: Pin } }).npm.impeccable;

const home = () => path.join(process.env.PROOFMILL_TOOLS_DIR ?? path.join(os.homedir(), '.proofmill', 'tools'), 'impeccable');
const pkg = (dir: string) => path.join(dir, 'node_modules', 'impeccable');

/** The detector's start file, when the pinned version is there. */
export function detector(dir = home()): string | undefined {
  try {
    const { version } = JSON.parse(readFileSync(path.join(pkg(dir), 'package.json'), 'utf8')) as { version: string };
    const file = path.join(pkg(dir), 'cli', 'bin', 'cli.js');
    return version === pin().version && existsSync(file) ? file : undefined;
  } catch {
    return undefined;
  }
}

/** What npm wrote down for each package has to be what is pinned here. */
export function lockTrouble(lock: { packages?: Record<string, { integrity?: string; version?: string }> }, want: Record<string, string>): string | undefined {
  const got = Object.entries(lock.packages ?? {}).filter(([k]) => k);
  if (!got.some(([k]) => k === 'node_modules/impeccable')) return 'the package is missing';
  for (const [k, v] of got) {
    const name = k.replace(/^.*node_modules\//, '');
    if (!Object.hasOwn(want, name)) return `an unexpected package came with it: ${name}`;
    if (v.integrity !== want[name]) return `${name} is not the version that was checked`;
  }
  return undefined;
}

/** Installs the pinned version into Proofmill's own folder; no install script runs, nothing global changes. */
export function installDetector(dir = home()): string {
  const p = pin();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), '{"private":true}\n');
  const args = ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', `impeccable@${p.version}`];
  // npm is a script on Windows and needs the shell there; every argument above is fixed text.
  const r = process.platform === 'win32'
    ? spawnSync(`npm ${args.join(' ')}`, { cwd: dir, shell: true, encoding: 'utf8', windowsHide: true, timeout: 180_000 })
    : spawnSync('npm', args, { cwd: dir, encoding: 'utf8', timeout: 180_000 });
  const lock = path.join(dir, 'package-lock.json');
  const trouble = r.status !== 0 ? (r.stderr || r.error?.message || 'npm failed').trim().split('\n').slice(-1)[0] : lockTrouble(JSON.parse(readFileSync(lock, 'utf8')) as Parameters<typeof lockTrouble>[0], p.packages);
  const file = trouble ? undefined : detector(dir);
  if (!file) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`the design detector was not installed: ${trouble ?? 'its start file is missing'}`);
  }
  return `design detector ${p.version} (${p.license}): ${dir}`;
}

export interface Tell { id: string; name: string; detail: string; where: string }

/** The detector's answer. Anything that is not a list of findings is an error, never "nothing found". */
export function readTells(stdout: string): Tell[] {
  const rows = JSON.parse(stdout) as { antipattern: string; name: string; snippet?: string; selector?: string }[];
  if (!Array.isArray(rows) || rows.some((r) => typeof r.antipattern !== 'string')) throw new Error('the design detector gave an unknown answer');
  return rows.map((r) => ({ id: r.antipattern, name: r.name ?? r.antipattern, detail: (r.snippet ?? '').replace(/\s+/g, ' ').slice(0, 120), where: (r.selector ?? '').slice(0, 80) }));
}

/** Scans the one page that is open in the browser at this port, as it stands. Not blocking: the robot still serves the page. */
export function scan(file: string, port: number): Promise<Tell[]> {
  return new Promise((done, fail) => {
    // Its own empty folder of settings: the project's files must not be able to switch a rule off.
    const child = spawn(process.execPath, [file, 'detect', '--json', '--no-config', '--no-advisory', '--cdp', String(port)], { cwd: path.dirname(file), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: SCAN_MS });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-500); });
    child.once('error', fail);
    child.once('close', (code) => {
      // 0: clean, 2: findings; anything else could not look.
      if (code !== 0 && code !== 2) return fail(new Error(`the design detector could not look: ${err.trim().split('\n').slice(-1)[0] || `code ${code}`}`));
      try { done(out.trim() ? readTells(out) : []); } catch (e) { fail(e as Error); }
    });
  });
}

/** One line per kind of fault, with the screens it was seen on. */
export function tellLines(seen: { screen: string; tells: Tell[] }[], allow: Record<string, string> = {}): string[] {
  const kinds = new Map<string, { t: Tell; screens: Set<string>; places: Set<string> }>();
  for (const s of seen) for (const t of s.tells) {
    if (Object.hasOwn(allow, t.id)) continue;
    const k = kinds.get(t.id) ?? { t, screens: new Set(), places: new Set() };
    k.screens.add(s.screen);
    if (t.where) k.places.add(t.where);
    kinds.set(t.id, k);
  }
  return [...kinds].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, k]) => `${id}: ${k.t.name}${k.t.detail ? ` (${k.t.detail})` : ''}; at ${[...k.places].slice(0, 3).join(', ') || 'the page'}; on ${[...k.screens].slice(0, 4).join(', ')}${k.screens.size > 4 ? ` and ${k.screens.size - 4} more` : ''}`);
}
