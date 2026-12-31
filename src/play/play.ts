// The robot user. Starts the app, plays the project's own flows on a phone and a desktop size, then
// taps around at random (with fixed seeds, so a failure repeats), and reports what a person would
// notice: errors, failed requests, blank or overflowing screens, dead ends, data lost on reload.
// No model is called. Playwright comes from the project; the browser is the installed Chrome or Edge.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { resolveInvocation } from '../tools/output.ts';
import { detector, scan, tellLines, type Tell } from './tells.ts';
import { layoutFaults, textLoad } from './layout.ts';
import { productOf } from './product.ts';

export const PLAY_FILE = 'proofmill.play.json';
export const PLAY_DIR = path.join('.proofmill', 'play');
const SHOTS_OF = 'surum.txt';
/** The product the last pictures were taken of. */
export const shotsOf = (repo: string): string | undefined => { try { return readFileSync(path.join(repo, PLAY_DIR, SHOTS_OF), 'utf8'); } catch { return undefined; } };

export type Step =
  | { tap: string }
  | { type: [field: string, text: string] }
  | { press: string }
  | { expect: string }
  | { gone: string }
  | { reload: true }
  /** The text at this place must be the same after a reload. */
  | { keeps: string }
  | { wait: number }
  | { shot: string }
  /** Another page of the same app. */
  | { open: string }
  /** What the app gets when it asks for data from here on; "ok" ends it. */
  | { net: Net };

export const NETS = ['offline', 'slow', 'fail', 'ok'] as const;
type Net = (typeof NETS)[number];

export interface PlayConfig {
  /** How to start the app; "{port}" is replaced and also given as PORT. */
  start?: { cmd: string; args: string[] };
  /** Or a folder of ready files to serve. */
  static?: string;
  /** Path opened first, default "/". */
  open?: string;
  flows: { name: string; steps: Step[] }[];
  /**
   * How many words may be on the screen at once. `allow`: CSS of places made for reading (an article,
   * a legal text), which are not counted. Without this the count is only a note.
   */
  words?: { max: number; allow?: string[] };
  /** Signs of a template the chosen direction wants all the same, each with its reason. */
  design?: { allow: Record<string, string> };
  /** Random taps per seed and size; 0 turns the bot off. */
  bot?: { taps?: number; seeds?: number };
  /**
   * Other hosts that may receive writes (POST and the like), and other local services the app needs
   * ("localhost:3001"), which are closed altogether unless named here. Default: none.
   */
  allowWritesTo?: string[];
}

export const SIZES = { phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 800 }, 'small-phone': { width: 360, height: 640 }, tablet: { width: 820, height: 1180 } } as const;
/** Dates and numbers look in the robot's browser as they do on this computer. */
const LOCALE = Intl.DateTimeFormat().resolvedOptions().locale;
/** The two every run plays; the others only when the whole product is checked. */
const USUAL = ['phone', 'desktop'] as const;
/** More words than this at once is worth a note in any app. */
export const MANY_WORDS = 60;
/** Time until something is painted, on this machine, without a network in between. */
const SLOW_PAINT_MS = 2_500;
type Size = keyof typeof SIZES;

export interface PlayResult {
  ok: boolean;
  /** Problems, without ports and times, sorted: two equal runs print equal text. */
  problems: string[];
  /** Worth knowing, never a failure. */
  notes: string[];
  shots: string[];
  taps: number;
  /** Signs of a screen nobody designed; absent when the detector is not installed or was not asked. */
  tells?: string[];
}

const STEP_MS = 5_000;
const START_MS = 60_000;
const TELLS_MS = 60_000;

export function loadPlay(repo: string): PlayConfig {
  const file = path.join(repo, PLAY_FILE);
  if (!existsSync(file)) throw new Error(`${PLAY_FILE} not found in ${repo}`);
  const c = JSON.parse(readFileSync(file, 'utf8')) as PlayConfig;
  const bad = (why: string): never => { throw new Error(`${PLAY_FILE}: ${why}`); };
  if (!c.start === !c.static) bad('needs either "start" (cmd, args) or "static" (a folder)');
  if (c.start && (typeof c.start.cmd !== 'string' || !Array.isArray(c.start.args))) bad('"start" needs cmd and args');
  if (c.open !== undefined && !/^\/(?!\/)/.test(c.open)) bad('"open" must be a path such as "/" on the started app');
  if (!Array.isArray(c.flows) || !c.flows.length) bad('needs at least one flow');
  if (c.words !== undefined && !(Number.isInteger(c.words?.max) && c.words.max > 0 && (c.words.allow ?? []).every((x) => typeof x === 'string'))) bad('"words" needs "max", a whole number, and may have "allow", a list of CSS places');
  if (c.design !== undefined && !(c.design && typeof c.design.allow === 'object' && c.design.allow && Object.values(c.design.allow).every((x) => typeof x === 'string' && x.trim().length > 5))) bad('"design" needs "allow": the name of a sign and the reason it is wanted, such as {"overused-font": "the brand font"}');
  const known = ['tap', 'type', 'press', 'expect', 'gone', 'reload', 'keeps', 'wait', 'shot', 'open', 'net'];
  for (const f of c.flows) {
    if (!f.name || !Array.isArray(f.steps)) bad('every flow needs a name and steps');
    for (const s of f.steps) if (Object.keys(s).length !== 1 || !known.includes(Object.keys(s)[0])) bad(`flow "${f.name}": unknown step ${JSON.stringify(s)}`);
    for (const s of f.steps) {
      if ('net' in s && !NETS.includes(s.net)) bad(`flow "${f.name}": net must be ${NETS.join(', ')}`);
      if ('open' in s && !/^\/(?!\/)/.test(s.open)) bad(`flow "${f.name}": open must be a path such as "/ayarlar"`);
    }
    if (!f.steps.some((s) => 'expect' in s || 'gone' in s || 'keeps' in s)) bad(`flow "${f.name}" checks nothing; add an "expect"`);
  }
  return c;
}

export async function loadPlaywright(repo: string): Promise<typeof import('playwright')> {
  const from = createRequire(path.join(repo, 'package.json'));
  for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
    let file: string;
    try {
      file = from.resolve(name);
    } catch {
      continue;
    }
    const m = await import(pathToFileURL(file).href);
    return (m.chromium ? m : m.default) as typeof import('playwright');
  }
  throw new Error('playwright is not installed in this project: npm install -D playwright');
}

export async function launch(pw: typeof import('playwright'), args: string[] = []): Promise<Browser> {
  const why: string[] = [];
  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      return await pw.chromium.launch({ channel, headless: true, args });
    } catch (e) {
      why.push((e as Error).message.split('\n')[0]);
    }
  }
  throw new Error(`no browser could be started: ${why.join(' | ')}`);
}

export const freePort = () => new Promise<number>((done, fail) => {
  const s = createNetServer();
  s.once('error', fail);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address() as { port: number };
    s.close(() => done(port));
  });
});

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg' };

function serve(dir: string, port: number): Promise<Server> {
  const root = path.resolve(dir);
  const server = createServer((req, res) => {
    try {
      const name = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
      const file = path.join(root, name.endsWith('/') ? `${name}index.html` : name);
      const real = realpathSync(file);
      if (!real.startsWith(root + path.sep)) throw new Error('outside');
      const body = readFileSync(real);
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', () => done(server)));
}

interface App { origin: string; stop(): void }

async function startApp(repo: string, c: PlayConfig): Promise<App> {
  const port = await freePort();
  if (c.static) {
    const dir = path.resolve(repo, c.static);
    if (!existsSync(dir)) throw new Error(`folder "${c.static}" does not exist; build the app first`);
    const [real, home] = [realpathSync(dir), realpathSync(repo)];
    if (real !== home && !real.startsWith(home + path.sep)) throw new Error(`folder "${c.static}" is outside the project`);
    const server = await serve(real, port);
    return { origin: `http://127.0.0.1:${port}`, stop: () => { server.closeAllConnections(); server.close(); } };
  }
  const inv = resolveInvocation(c.start!.cmd, c.start!.args.map((a) => a.replaceAll('{port}', String(port))));
  const mark = randomUUID();
  const child: ChildProcess = spawn(inv.file, inv.args, { cwd: repo, shell: inv.shell, windowsHide: true, detached: process.platform !== 'win32', env: { ...process.env, PORT: String(port), BROWSER: 'none', PROOFMILL_PLAY: mark }, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  let gone: string | undefined;
  const hear = (d: Buffer) => { said = (said + d.toString()).slice(-4_000); };
  child.stdout!.on('data', hear);
  child.stderr!.on('data', hear);
  child.once('error', (e) => { gone = e.message; });
  child.once('exit', (code) => { gone ??= `it ended with code ${code}`; });
  const startedAt = Date.now();
  const stop = () => {
    if (!child.pid) return;
    // The dev server is often a grandchild (npm → node): end the tree this function started.
    if (process.platform !== 'win32') {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
      if (process.platform !== 'linux' || !existsSync('/proc/self/environ')) return;
      // A server that left the group still carries this run's mark in its environment.
      for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid)) {
        try {
          if (readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`PROOFMILL_PLAY=${mark}`)) process.kill(Number(pid), 'SIGTERM');
        } catch { /* gone, or somebody else's */ }
      }
      return;
    }
    const end = (pid: number) => spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    if (child.exitCode === null) { end(child.pid); return; }
    // The launcher ended and left its children: Windows still names it as their parent. The start
    // time keeps out a stranger that was a child of an older process with the same number.
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${child.pid}' | ForEach-Object { "$($_.ProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }`], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
    for (const m of (r.stdout ?? '').matchAll(/^(\d+) (\d+)\s*$/gm)) if (Number(m[2]) >= startedAt - 1_000) end(Number(m[1]));
  };
  const until = Date.now() + START_MS;
  while (Date.now() < until && !gone) {
    for (const host of ['127.0.0.1', 'localhost']) {
      try {
        const r = await fetch(`http://${host}:${port}${c.open ?? '/'}`, { redirect: 'manual', signal: AbortSignal.timeout(3_000) });
        await r.body?.cancel();
        return { origin: `http://${host}:${port}`, stop };
      } catch { /* not up yet */ }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  stop();
  throw new Error(`the app did not start: ${gone ?? `no answer on port ${port} in ${START_MS / 1000}s (does the command use {port}?)`}\n${said.trim().slice(-800)}`);
}

const isCss = (what: string) => /^(css=|[#.[])/.test(what);

/** Something visible that reads `what`, or matches it as CSS ("#id", ".class", "[attr"). */
function seen(page: Page, what: string): Locator {
  const l = isCss(what) ? page.locator(what) : page.getByText(what).or(page.getByRole('button', { name: what })).or(page.getByRole('link', { name: what })).or(page.getByRole('img', { name: what }));
  return l.filter({ visible: true }).first();
}

/** The control a person would use for this name: an exact button first, plain text last. */
async function control(page: Page, what: string, typing: boolean): Promise<Locator> {
  if (isCss(what)) return seen(page, what);
  const press = [true, false].flatMap((exact) => [page.getByRole('button', { name: what, exact }), page.getByRole('link', { name: what, exact }), page.getByLabel(what, { exact }), page.getByText(what, { exact })]);
  const write = [true, false].flatMap((exact) => [page.getByRole('textbox', { name: what, exact }), page.getByLabel(what, { exact }), page.getByPlaceholder(what, { exact })]);
  const until = Date.now() + STEP_MS;
  do {
    for (const l of typing ? write : press) {
      const v = l.filter({ visible: true });
      if (await v.count()) return v.first();
    }
    await page.waitForTimeout(100);
  } while (Date.now() < until);
  throw new Error(`nothing on screen is called "${what}"`);
}

const isLocal = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost)$/.test(host);

class Watch {
  problems = new Set<string>();
  notes = new Set<string>();
  /** The fullest screen of each flow: its words. */
  private full = new Map<string, { n: number; from: string }>();
  readonly strict: boolean;
  readonly words?: PlayConfig['words'];
  readonly origin: string;
  constructor(origin: string, o: { strict?: boolean; words?: PlayConfig['words'] } = {}) { this.origin = origin; this.strict = !!o.strict; this.words = o.words; }
  read(at: string, t: { n: number; from: string }): void { if (t.n > (this.full.get(at)?.n ?? 0)) this.full.set(at, t); }
  /** Counted at the end, so one full screen is one problem however often it was seen. */
  countWords(): void {
    for (const [at, t] of this.full) {
      const text = `too much to read: ${t.n} words on one screen, most in "${t.from}"`;
      if (this.words && t.n > this.words.max) this.bad(at, `${text} (at most ${this.words.max}); show it with an icon, a picture or a movement`);
      else if (!this.words && t.n > MANY_WORDS) this.notes.add(this.clean(`${at}: ${text}`));
    }
  }

  /** The started app itself, under either of its local names. */
  private own(u: URL): boolean { return isLocal(u.hostname) && u.port === new URL(this.origin).port; }
  clean(text: string): string {
    return text.replaceAll(this.origin, '').replace(/https?:\/\/(localhost|127\.0\.0\.1):\d+/g, '').replace(/[?&](t|v|_)=[\w.-]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  bad(at: string, what: string): void { this.problems.add(`${at}: ${this.clean(what)}`); }

  async guard(context: BrowserContext, at: () => string, allow: string[], net: { now: Net; at: number }): Promise<void> {
    // While the robot itself cuts the line, failed requests are the point of the flow; an error the app does not catch still counts.
    // Only what the robot cut is excused: data in "fail", everything while there is no network.
    const cut = (kind?: string) => net.now === 'offline' || ((kind === undefined || DATA.includes(kind)) && (net.now === 'fail' || Date.now() - net.at < 1_500));
    await context.route('**/*', async (route) => {
      const q = route.request();
      const u = new URL(q.url());
      const data = DATA.includes(q.resourceType());
      if (data && net.now === 'fail') return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' });
      if (data && net.now === 'slow') await new Promise((r) => setTimeout(r, SLOW_MS));
      if (!/^https?:$/.test(u.protocol) || this.own(u)) return route.continue().catch(() => {});
      const named = allow.includes(u.host) || (!isLocal(u.hostname) && allow.includes(u.hostname));
      if (isLocal(u.hostname) && !named) { this.notes.add(`another local service was blocked: ${u.host} (allowWritesTo permits it)`); return route.abort('aborted'); }
      // A robot that taps everything must not write to a live service or walk off to another site.
      if (q.isNavigationRequest()) { this.notes.add(`link leaves the app: ${u.hostname}`); return route.abort('aborted'); }
      if (!['GET', 'HEAD', 'OPTIONS'].includes(q.method()) && !named) { this.notes.add(`write to ${u.hostname} was blocked (allowWritesTo permits it)`); return route.abort('aborted'); }
      return route.continue();
    });
    await context.routeWebSocket(/.*/, (ws) => {
      const u = new URL(ws.url());
      if (this.own(u) || allow.includes(u.host)) { ws.connectToServer(); return; }
      this.notes.add(`live connection to ${u.host} was blocked (allowWritesTo permits it)`);
      void ws.close();
    });
    context.on('page', (page) => {
      page.on('pageerror', (e) => this.bad(at(), `error: ${e.message}`));
      page.on('console', (m) => { if (m.type() === 'error' && !cut() && !/^Failed to load resource/.test(m.text())) this.bad(at(), `console error: ${m.text()}`); });
      page.on('response', (r) => { if (r.status() >= 400 && !cut(r.request().resourceType()) && !r.url().endsWith('/favicon.ico')) this.bad(at(), `request failed: ${r.status()} ${r.url()}`); });
      page.on('requestfailed', (r) => { const f = r.failure()?.errorText ?? ''; if (!/ERR_ABORTED/.test(f) && !cut(r.resourceType())) this.bad(at(), `request failed: ${f} ${r.url()}`); });
      page.on('dialog', (d) => void d.accept().catch(() => {}));
      page.on('crash', () => this.bad(at(), 'the page crashed'));
    });
  }
}

const DATA = ['xhr', 'fetch', 'eventsource'];
const BLANK_MS = 2_000;
/** How long a slow answer takes: long enough to see whether the screen says it is waiting. */
const SLOW_MS = 3_000;

/** Empty for two seconds. A page that is just reloading is empty for a moment; that is no fault. */
async function staysBlank(page: Page): Promise<boolean> {
  for (const until = Date.now() + BLANK_MS; ; await page.waitForTimeout(100)) {
    const empty = await page.evaluate(() => !document.body?.innerText.trim()
      && ![...document.querySelectorAll('canvas, img, svg, video, input')].some((e) => e.getBoundingClientRect().width > 0)).catch(() => true);
    if (!empty) return false;
    if (Date.now() > until) return true;
  }
}

/** What is wrong with the screen as it stands. Random typing fills boxes with nonsense, so there a cut text is only a note. */
async function lookAt(page: Page, at: string, w: Watch, typed = false): Promise<void> {
  if (await staysBlank(page)) return w.bad(at, 'the screen is blank');
  const seen = await page.evaluate(() => {
    const root = document.documentElement;
    const visible = (e: Element) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
    const name = (e: Element) => (e.getAttribute('aria-label') || (e as HTMLElement).innerText || e.id || e.tagName).trim().slice(0, 40);
    const controls = [...document.querySelectorAll('button, a[href], input, select, textarea, [role=button]')].filter(visible);
    return {
      over: root.scrollWidth - root.clientWidth,
      cut: controls.filter((e) => e.scrollWidth > e.clientWidth + 1 && !/^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName) && getComputedStyle(e).display !== 'inline').map(name),
      nameless: controls.filter((e) => !name(e) || (name(e) === e.tagName && !e.querySelector('img[alt], svg title') && !(e as HTMLInputElement).labels?.length)).map((e) => e.outerHTML.slice(0, 80)),
      small: controls.filter((e) => { const r = e.getBoundingClientRect(); return (r.width < 24 || r.height < 24) && getComputedStyle(e).display !== 'inline'; }).map(name),
    };
  });
  for (const f of await page.evaluate(layoutFaults)) {
    if (f.sure && !typed) w.bad(at, f.text);
    else w.notes.add(w.clean(f.text));
  }
  // Nonsense typed at random is not the app's text.
  if (!typed) w.read(at, await page.evaluate(textLoad, w.words?.allow ?? []));
  if (seen.over > 1) w.bad(at, `the page is ${seen.over} px wider than the screen (sideways scrolling)`);
  for (const c of seen.cut) w.bad(at, `text does not fit in "${c}"`);
  // For the whole product these are faults: a screen reader and a thumb are users too.
  const say = (text: string) => (w.strict ? w.bad(at, text) : void w.notes.add(w.clean(text)));
  for (const c of seen.nameless) say(`control without a readable name: ${w.clean(c)}`);
  for (const c of seen.small) say(`small touch target (under 24 px): "${w.clean(c)}"`);
}

async function runStep(page: Page, s: Step, o: { at: string; w: Watch; net: { now: Net; at: number }; shot: (name: string) => Promise<void> }): Promise<void> {
  if ('tap' in s) await (await control(page, s.tap, false)).click({ timeout: STEP_MS });
  else if ('type' in s) await (await control(page, s.type[0], true)).fill(s.type[1], { timeout: STEP_MS });
  else if ('press' in s) await page.keyboard.press(s.press);
  else if ('expect' in s) await seen(page, s.expect).waitFor({ state: 'visible', timeout: STEP_MS });
  else if ('gone' in s) await seen(page, s.gone).waitFor({ state: 'hidden', timeout: STEP_MS });
  else if ('reload' in s) await page.reload({ waitUntil: 'load', timeout: START_MS });
  else if ('wait' in s) await page.waitForTimeout(Math.min(s.wait, 10_000));
  else if ('open' in s) await page.goto(o.w.origin + s.open, { waitUntil: 'load', timeout: START_MS });
  else if ('net' in s) {
    Object.assign(o.net, { now: s.net, at: Date.now() });
    await page.context().setOffline(s.net === 'offline');
  } else if ('shot' in s) { await lookAt(page, o.at, o.w); await o.shot(s.shot); }
  else {
    const before = (await seen(page, s.keeps).innerText({ timeout: STEP_MS })).trim();
    await page.reload({ waitUntil: 'load', timeout: START_MS });
    let after: string | undefined;
    const until = Date.now() + STEP_MS;
    do {
      after = (await seen(page, s.keeps).innerText({ timeout: STEP_MS }).catch(() => undefined))?.trim();
      if (after === before) return;
      await page.waitForTimeout(100);
    } while (Date.now() < until);
    throw new Error(`lost after reload: ${s.keeps} was "${before.slice(0, 80)}", now ${after === undefined ? 'gone' : `"${after.slice(0, 80)}"`}`);
  }
}

/** Small seeded generator (mulberry32): the same seed taps the same way. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CONTROLS = 'button:not([disabled]), a[href], input:not([disabled]):not([type=file]), select:not([disabled]), textarea:not([disabled]), [role=button]:not([aria-disabled=true])';
const WORDS = ['', 'a', 'Şule Ğüç', '0', '-1', '99999999999', '<b>x</b>', 'a very long text '.repeat(12)];

/** Taps and types at random. `last` lets a problem be told with the taps that led to it. */
async function bot(page: Page, seed: number, taps: number, at: string, w: Watch, trail: string[]): Promise<number> {
  const rnd = random(seed);
  let done = 0;
  let stuck = 0;
  while (done < taps) {
    const all = await page.locator(CONTROLS).all();
    const ready: Locator[] = [];
    for (const l of all.slice(0, 80)) if (await l.isVisible().catch(() => false)) ready.push(l);
    if (!ready.length) {
      // Between two screens is fine; nothing to press for three seconds is a dead end.
      if (++stuck > 6) { w.bad(at, `dead end: nothing to press after ${trail.slice(-3).join(' → ') || 'opening'}`); return done; }
      await page.waitForTimeout(500);
      continue;
    }
    stuck = 0;
    const l = ready[Math.floor(rnd() * ready.length)];
    const word = WORDS[Math.floor(rnd() * WORDS.length)];
    const what = await l.evaluate((e) => ({ tag: e.tagName, type: (e as HTMLInputElement).type ?? '', name: (e.getAttribute('aria-label') || (e as HTMLElement).innerText || (e as HTMLInputElement).placeholder || e.id || e.tagName).trim().slice(0, 30) })).catch(() => undefined);
    done++;
    if (!what) continue;
    trail.push(what.name);
    try {
      if (what.tag === 'TEXTAREA' || (what.tag === 'INPUT' && /^(text|search|email|url|tel|password|number|)$/.test(what.type))) await l.fill(what.type === 'number' ? String(Math.floor(rnd() * 1e6) - 5) : word, { timeout: 1_000 });
      else if (what.tag === 'SELECT') { const n = await l.locator('option').count(); if (n) await l.selectOption({ index: Math.floor(rnd() * n) }, { timeout: 1_000 }); }
      else await l.click({ timeout: 1_000 });
    } catch { /* covered or gone meanwhile: a person would tap something else */ }
    await page.waitForTimeout(30);
    if (done % 10 === 0) await lookAt(page, at, w, true).catch(() => {});
  }
  await lookAt(page, at, w, true).catch(() => {});
  return done;
}

export async function play(repo: string, o: { config?: PlayConfig; bot?: boolean; /** The whole product: every size, and accessibility and speed count. */ whole?: boolean } = {}): Promise<PlayResult> {
  const c = o.config ?? loadPlay(repo);
  const pw = await loadPlaywright(repo);
  const out = path.join(repo, PLAY_DIR);
  const product = productOf(repo);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const app = await startApp(repo, c);
  let browser: Browser | undefined;
  const w = new Watch(app.origin, { strict: o.whole, words: c.words });
  const sizes = (o.whole ? Object.keys(SIZES) : USUAL) as Size[];
  const shots: string[] = [];
  let taps = 0;
  let tells: string[] | undefined;
  /** Every screen the flows reach, once more in a browser of its own: the detector reads the page that is open. */
  const lookForTells = async (): Promise<string[] | undefined> => {
    const file = detector();
    if (!file) {
      w.notes.add('signs of a template were not looked for: the design detector is not installed (proofmill tools --install)');
      return undefined;
    }
    const port = await freePort();
    const own = await launch(pw, [`--remote-debugging-port=${port}`]);
    const found: { screen: string; tells: Tell[] }[] = [];
    const until = Date.now() + TELLS_MS;
    try {
      for (const [i, f] of c.flows.entries()) {
        if (Date.now() > until) {
          w.notes.add(`signs of a template: ${c.flows.length - i} flow(s) were not looked at, the time was up`);
          break;
        }
        const net = { now: 'ok' as Net, at: 0 };
        const context = await own.newContext({ viewport: SIZES.phone, hasTouch: true, isMobile: true, locale: LOCALE, serviceWorkers: 'block' });
        // Faults of the flow itself were already counted; here they only end it.
        const quiet = new Watch(app.origin, {});
        try {
          await quiet.guard(context, () => f.name, c.allowWritesTo ?? [], net);
          const page = await context.newPage();
          await page.goto(app.origin + (c.open ?? '/'), { waitUntil: 'load', timeout: START_MS });
          const shot = async (name: string) => { found.push({ screen: `${f.name}/${name}`, tells: await scan(file, port) }); };
          for (const s of f.steps) await runStep(page, s, { at: f.name, w: quiet, net, shot });
          await shot('end');
        } catch (e) {
          w.notes.add(w.clean(`signs of a template: ${f.name} was not looked at to its end: ${(e as Error).message.split('\n')[0]}`));
        } finally {
          await context.close();
        }
      }
    } finally {
      await own.close().catch(() => {});
    }
    return found.length ? tellLines(found, c.design?.allow) : undefined;
  };
  try {
    browser = await launch(pw);
    const b = browser;
    const session = async (size: Size, name: string, fn: (page: Page, at: string, where: { step: string }, net: { now: Net; at: number }) => Promise<void>) => {
      const where = { step: 'opening' };
      const net = { now: 'ok' as Net, at: 0 };
      const at = `${size} · ${name}`;
      const context = await b.newContext({ viewport: SIZES[size], hasTouch: size !== 'desktop', isMobile: size !== 'desktop', locale: LOCALE, serviceWorkers: 'block' });
      try {
        await w.guard(context, () => at, c.allowWritesTo ?? [], net);
        const page = await context.newPage();
        await page.goto(app.origin + (c.open ?? '/'), { waitUntil: 'load', timeout: START_MS });
        await page.waitForTimeout(300);
        await lookAt(page, at, w);
        if (o.whole) {
          const paint = await page.evaluate(() => performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0);
          if (paint > SLOW_PAINT_MS) w.bad(at, `slow start: nothing on the screen for ${Math.round(paint / 100) / 10} s`);
        }
        await fn(page, at, where, net);
      } catch (e) {
        w.bad(at, `${where.step}: ${(e as Error).message.split('\n')[0]}`);
      } finally {
        await context.close();
      }
    };
    const jobs: (() => Promise<void>)[] = [];
    for (const size of sizes) {
      for (const f of c.flows) {
        jobs.push(() => session(size, f.name, async (page, at, where, net) => {
          const shot = async (name: string) => {
            const file = path.join(out, `${size}-${f.name}-${name}.png`.replace(/[^\p{L}\p{N}.-]+/gu, '_'));
            await page.screenshot({ path: file });
            shots.push(file);
          };
          for (const [i, s] of f.steps.entries()) {
            where.step = `step ${i + 1} ${JSON.stringify(s)}`;
            try {
              await runStep(page, s, { at, w, net, shot });
            } catch (e) {
              await shot('ERROR').catch(() => {});
              throw e;
            }
          }
          await lookAt(page, at, w);
          await shot('end');
        }));
      }
      const n = o.bot === false ? 0 : c.bot?.taps ?? 60;
      for (let seed = 1; n > 0 && seed <= (c.bot?.seeds ?? 2); seed++) {
        jobs.push(() => session(size, `random ${seed}`, async (page, at, where) => {
          where.step = 'random taps';
          const trail: string[] = [];
          const made = await bot(page, seed, n, at, w, trail);
          taps += made;
        }));
      }
    }
    // Three pages at a time: quick without starving the app or the machine.
    await Promise.all(Array.from({ length: 3 }, async () => { for (let j = jobs.shift(); j; j = jobs.shift()) await j(); }));
    if (o.whole) tells = await lookForTells();
  } finally {
    await browser?.close().catch(() => {});
    app.stop();
  }
  w.countWords();
  if (product && !o.config) writeFileSync(path.join(out, SHOTS_OF), product);
  return { ok: !w.problems.size, problems: [...w.problems].sort(), notes: [...w.notes].sort(), shots: shots.sort(), taps, ...(tells ? { tells } : {}) };
}
