// The page on the owner's phone, with nothing installed there: Tailscale on this computer gives it an
// https address on the internet, and the owner's password is the lock. The password is set on this
// computer's own page and only its scrypt hash is kept. Wrong tries make everybody wait longer and
// longer; a phone that is already in stays in. The address is closed when the page server ends.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { findOnPath } from '../agents/resolve.ts';
import { SettingsError, settingsPath } from '../setup/settings.ts';

const FREE_TRIES = 5;
const LONGEST_WAIT_MS = 3600_000;
const STAYS_MS = 90 * 86_400_000;
const MAX_PHONES = 10;
export const MIN_PASSWORD = 10;

interface Lock { salt: string; hash: string; wrong: number; until: number; phones: { id: string; at: number }[] }
const file = () => path.join(path.dirname(settingsPath()), 'telefon.json');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const stretch = (password: string, salt: string) => new Promise<Buffer>((ok, no) => scrypt(password.normalize('NFKC'), Buffer.from(salt, 'hex'), 32, { N: 2 ** 16, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k))));

/** Undefined when no password was set. A file that cannot be read lets nobody in. */
function read(): Lock | undefined {
  try {
    const l = JSON.parse(readFileSync(file(), 'utf8')) as Lock;
    return /^[0-9a-f]{64}$/.test(l.hash) && /^[0-9a-f]{32}$/.test(l.salt) && Array.isArray(l.phones) ? l : undefined;
  } catch {
    return undefined;
  }
}
function write(l: Lock): void {
  mkdirSync(path.dirname(file()), { recursive: true });
  writeFileSync(`${file()}.tmp`, JSON.stringify(l), { mode: 0o600 });
  renameSync(`${file()}.tmp`, file());
}

export const hasPassword = (): boolean => !!read();
export const phonesIn = (now = Date.now()): number => read()?.phones.filter((p) => now - p.at < STAYS_MS).length ?? 0;

/** A new password also throws out every phone that is in. */
export async function setPassword(password: unknown): Promise<void> {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > 200 || new Set(password).size < 5) throw new SettingsError(`the password needs at least ${MIN_PASSWORD} characters and must be hard to guess; three or four unrelated words work well`);
  const salt = randomBytes(16).toString('hex');
  write({ salt, hash: (await stretch(password, salt)).toString('hex'), wrong: 0, until: 0, phones: [] });
}
export function forgetPhones(): void {
  const l = read();
  if (l) write({ ...l, phones: [] });
}

let busy = false;
/** One try at a time for the whole internet, so guessing cannot be sped up or used to load this computer. */
export async function login(password: unknown, now = Date.now()): Promise<{ token: string } | { waitMs: number } | { wrong: true }> {
  const l = read();
  if (!l) return { waitMs: LONGEST_WAIT_MS };
  if (l.until > now) return { waitMs: l.until - now };
  if (busy) return { waitMs: 2_000 };
  busy = true;
  try {
    const right = typeof password === 'string' && password.length <= 200 && timingSafeEqual(await stretch(password, l.salt), Buffer.from(l.hash, 'hex'));
    const today = read();
    // The password was changed while this one was being checked.
    if (!today || today.hash !== l.hash) return { wrong: true };
    if (!right) {
      const wrong = today.wrong + 1;
      write({ ...today, wrong, until: wrong < FREE_TRIES ? 0 : now + Math.min(LONGEST_WAIT_MS, 60_000 * 2 ** Math.min(10, wrong - FREE_TRIES)) });
      return { wrong: true };
    }
    const token = randomBytes(32).toString('base64url');
    write({ ...today, wrong: 0, until: 0, phones: [...today.phones.filter((p) => now - p.at < STAYS_MS), { id: sha(token), at: now }].slice(-MAX_PHONES) });
    return { token };
  } finally {
    busy = false;
  }
}

const COOKIE = '__Host-pm';
export const cookieFor = (token: string): string => `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${STAYS_MS / 1000}`;
export function isIn(cookies: string | undefined, now = Date.now()): boolean {
  const token = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{43})(?:;|$)`).exec(cookies ?? '')?.[1];
  // Compared as hashes, so the time it takes says nothing about a stored value.
  return !!token && !!read()?.phones.some((p) => p.id === sha(token) && now - p.at < STAYS_MS);
}

// ── The address ──

export interface Address { url?: string; /** Where the owner allows this once in their Tailscale account. */ allow?: string; error?: string }
/** Something that can give this computer an address on the internet. */
export interface Outside { host: string; start(port: number, on: (a: Address) => void): () => void }

/** What `tailscale funnel` printed so far. */
export function readFunnel(text: string, host: string): Address {
  if (/Available on the internet/i.test(text)) return { url: `https://${host}/` };
  const allow = /https:\/\/login\.tailscale\.com\/f\/funnel\S*/.exec(text)?.[0];
  return allow ? { allow } : {};
}

/** This computer's Tailscale; undefined when it is not there or not connected. */
export function tailscale(): Outside | undefined {
  const usual = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe');
  const bin = findOnPath(['tailscale.exe', 'tailscale']) ?? (process.platform === 'win32' && existsSync(usual) ? usual : undefined);
  if (!bin) return undefined;
  let host: string;
  try {
    const s = JSON.parse(spawnSync(bin, ['status', '--json'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 }).stdout) as { BackendState: string; Self?: { DNSName?: string } };
    host = (s.Self?.DNSName ?? '').replace(/\.$/, '').toLowerCase();
    if (s.BackendState !== 'Running' || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return undefined;
  } catch {
    return undefined;
  }
  return {
    host,
    start(port, on) {
      // In the foreground: the address goes away with this process, nothing stays open behind it.
      const child = spawn(bin, ['funnel', '--yes', String(port)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      const more = (d: Buffer) => { text = (text + d).slice(-8_000); on(readFunnel(text, host)); };
      child.stdout.on('data', more);
      child.stderr.on('data', more);
      child.on('error', (e) => on({ error: e.message }));
      let ended = false;
      child.on('close', () => { if (!ended) on({ error: text.trim().split('\n').at(-1)?.slice(0, 200) || 'the address closed' }); });
      const stop = () => { ended = true; child.kill(); process.removeListener('exit', stop); };
      process.on('exit', stop);
      return stop;
    },
  };
}
