// `proofmill panel`: one page on this computer that shows how far the work is, who is doing what now,
// how full the accounts are and what happened last. The owner can change two things here: what the work
// is judged by, and which model does which job; one over the limits from setup only after a warning. Nothing starts or
// stops from here and no model is called. Nothing outside this computer can open it, unless the owner
// asks for `--phone`: then it has an address on the internet behind the owner's password (phone.ts).

import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultAgents } from '../agents/registry.ts';
import { checkpoints, alive, type TaskCheckpoint, type TeamCheckpoint } from '../engine/checkpoint.ts';
import type { Ready } from '../engine/ready.ts';
import { approve, criteriaFor, CORE, JOB_NAMES, NeedsError, needsRev, readDraft, readNeeds, type Needs } from '../engine/needs.ts';
import { GOOD, nameOf, readCard } from '../engine/score.ts';
import { CALL_TIMEOUT_MS } from '../router/budget.ts';
import { redactSecrets } from '../security/redact.ts';
import { detect, type Found } from '../setup/detect.ts';
import { settingsFor, SettingsError } from '../setup/settings.ts';
import { jobChoices, projectModels } from '../setup/setup.ts';
import { cookieFor, forgetPhones, hasPassword, isIn, login, MIN_PASSWORD, phonesIn, setPassword, type Address, type Outside } from './phone.ts';
import { idOf, lastAt, projects } from './projects.ts';
import type { Store } from '../store/db.ts';
import { openLedger, readCodexLimits, usedNow } from '../store/ledger.ts';
import { shown } from '../words.ts';

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'panel.html');
const DOOR = path.join(path.dirname(PAGE), 'giris.html');
const HOW = path.join(path.dirname(PAGE), 'how.html');
const ICON = path.join(path.dirname(PAGE), 'icon.png');

export type PartState = 'bitti' | 'suruyor' | 'takildi' | 'bekliyor';
export interface PanelState {
  project: string;
  /** What is happening in a few words. */
  doing: string;
  running: boolean;
  parts: { id: string; title: string; state: PartState; note?: string }[];
  /** Rough, from the finished parts of this project; absent until two are done. */
  minutesLeft?: number;
  sleepsUntil?: number;
  now: { who: string; what: string; since: number }[];
  accounts: { id: string; five?: number; week?: number; opens?: number }[];
  scores: { name: string; score: number; good: boolean }[];
  scoredAt?: number;
  /** `version`: the commit that was checked, which may be older than today's or on a work branch. */
  ready?: { ok: boolean; done: number; of: number; missing: string[]; version?: string };
  /** Changes when the list of criteria does. */
  rev: string;
  owner: string[];
  log: { at: number; text: string; ok: boolean }[];
}

const STEP: [RegExp, string][] = [
  [/^puan|^score/, 'scoring'], [/research-argue/, 'arguing over the research'], [/^research/, 'researching'], [/^idea/, 'arguing over the idea'], [/^ihtiyac|^needs/, 'listing what the work needs'], [/plan/, 'checking the plan'], [/^look/, 'looking at the screens'],
  [/accept|critic|test|repro/, 'writing the tests'], [/review|rebut|security/, 'reviewing the code'], [/fix/, 'fixing'], [/produce/, 'writing the code'], [/make|image/, 'making pictures or texts'],
  [/stuck part|settle it|missing|nothing moves|takılan|çözemedi|eksikler|kıpırdamıyor/, 'on watch, deciding'], [/diagnos/, 'looking at what is stuck'],
];
const said = (step: string | null) => STEP.find(([re]) => re.test(step ?? ''))?.[1] ?? step?.replace(/-/g, ' ') ?? 'working';
const utc = (s: string) => Date.parse(`${s.replace(' ', 'T')}Z`);
const readJson = <T>(file: string): T | undefined => { try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return undefined; } };

interface Live { pid: number; began: number; doing: string; sleepsUntil?: number; events: string[]; owner: string[]; parts: { id: string; state: string; ok: boolean; title: string }[] }
interface CallRow { step_key: string | null; agent_id: string; model: string | null; ok: number; duration_ms: number; error: string | null; at: string; status: string; task_id: number | null }

/** What the night writes down as it goes; the second place is where earlier versions had it. */
export const LIVE = [path.join('night', 'live.json'), path.join('gece', 'canli.json')];
const liveFile = (repo: string) => { const [now, before] = LIVE.map((f) => path.join(repo, '.proofmill', f)); return existsSync(now) ? now : before; };

/** The process of a night run that is still at work here. */
export function nightPid(repo: string): number | undefined {
  const l = readJson<Live>(liveFile(repo));
  return l && alive(l.pid) && !/^(finished|stopped|bitti|durdu)/.test(l.doing) ? l.pid : undefined;
}

/** Everything the page shows, read fresh. A project the factory never worked in gives an empty page. */
export function panelState(repo: string, now = Date.now(), withAccounts = true): PanelState {
  const s: PanelState = { project: path.basename(repo), doing: 'no work', running: false, parts: [], now: [], accounts: [], scores: [], rev: needsRev(repo), owner: [], log: [] };
  const live = readJson<Live>(liveFile(repo));
  const night = nightPid(repo) !== undefined;
  const file = path.join(repo, '.proofmill', 'state.db');
  let db: DatabaseSync | undefined;
  try {
    if (existsSync(file)) {
      db = new DatabaseSync(file, { readOnly: true });
      const open = checkpoints({ db } as Store).filter((c) => c.busy);
      const team = open.find((c) => c.kind === 'ekip')?.data as TeamCheckpoint | undefined;
      const tasks = team ? team.tasks : {};
      const doneIn = new Map(team?.done.map((d) => [d.id, d]));
      const list = night ? live!.parts : team?.parts.map((p) => ({ id: p.id, title: p.request.split('\n')[0].slice(0, 90), state: 'bekliyor', ok: false })) ?? (live?.parts ?? []);
      s.parts = list.map((p) => {
        const d = doneIn.get(p.id);
        const at: PartState = p.ok || d?.ok ? 'bitti' : tasks[p.id] !== undefined && !d ? 'suruyor' : d || !/^(bekliyor|baslamadi)$/.test(p.state) ? 'takildi' : 'bekliyor';
        return { id: p.id, title: p.title, state: at, ...(d && !d.ok ? { note: d.note.split('\n')[0].slice(0, 160) } : {}) };
      });
      const single = open.filter((c) => c.kind === 'task').map((c) => c.data as TaskCheckpoint);
      if (!s.parts.length) s.parts = single.map((t, i) => ({ id: `task-${i + 1}`, title: t.options.request.split('\n')[0].slice(0, 90), state: 'suruyor' as const }));
      s.running = night || open.length > 0;
      s.doing = night ? live!.doing : team ? 'writing the parts' : single.length ? 'doing one task' : live?.doing ?? s.doing;

      const calls = db.prepare('SELECT step_key, agent_id, model, ok, duration_ms, error, at, status, task_id FROM calls ORDER BY id DESC LIMIT 60').all() as unknown as CallRow[];
      // A call that a killed process left behind would look busy for ever.
      const longest = CALL_TIMEOUT_MS.high + 2 * 60_000;
      const busy = calls.filter((c) => c.status === 'pending' && now - utc(c.at) < longest);
      s.now = busy.map((c) => ({ who: c.model ?? shown(c.agent_id), what: said(c.step_key), since: utc(c.at) }));
      s.running ||= busy.length > 0;
      if (busy.length && s.doing === 'no work') s.doing = said(busy[0].step_key);
      s.log = calls.filter((c) => c.status !== 'pending').map((c) => ({ at: utc(c.at) + c.duration_ms, text: `${c.model ?? shown(c.agent_id)} · ${said(c.step_key)} · ${Math.max(1, Math.round(c.duration_ms / 60_000))} min${c.ok ? '' : `: ${(c.error ?? 'it failed').split('\n')[0].slice(0, 160)}`}`, ok: c.ok === 1 }));

      // A part's time is its model calls; the checks between them come on top, so this is a lower guess.
      const spent = db.prepare("SELECT SUM(c.duration_ms) AS ms FROM calls c JOIN tasks t ON t.id = c.task_id WHERE t.status = 'tamamlandi' AND c.status = 'done' GROUP BY c.task_id ORDER BY c.task_id DESC LIMIT 8").all() as { ms: number }[];
      const left = s.parts.filter((p) => p.state === 'bekliyor' || p.state === 'suruyor').length;
      if (s.running && left && spent.length >= 2) s.minutesLeft = Math.max(1, Math.round((spent.reduce((n, r) => n + r.ms, 0) / spent.length) * left / 60_000));
    }
  } catch {
    /* an older or half-made record: the rest of the page still stands */
  } finally {
    db?.close();
  }
  if (night) s.sleepsUntil = live!.sleepsUntil;
  s.owner = live?.owner ?? [];
  s.log.push(...(live?.events ?? []).map((e) => {
    const [, h, m, text] = /^(\d\d):(\d\d) (.*)$/s.exec(e) ?? [, '0', '0', e];
    const day = new Date(now);
    day.setHours(Number(h), Number(m), 0, 0);
    return { at: day.getTime() > now + 60_000 ? day.getTime() - 86_400_000 : day.getTime(), text: String(text), ok: !/error|^no watch|could not|not delivered/.test(String(text)) };
  }));
  s.log.sort((a, b) => b.at - a.at);
  s.log = s.log.slice(0, 60);

  const card = readCard(repo);
  s.scores = card?.lines.map((l) => ({ name: nameOf(l), score: l.score, good: l.score >= GOOD })) ?? [];
  if (card) s.scoredAt = Date.parse(card.at);
  const ready = readJson<Ready>(path.join(repo, '.proofmill', 'tam.json'));
  if (ready?.lines) {
    const own = ready.lines.filter((l) => l.state !== 'senin');
    s.ready = { ok: ready.ok, version: ready.commit?.slice(0, 7), done: own.filter((l) => l.state !== 'eksik').length, of: own.length, missing: own.filter((l) => l.state === 'eksik').map((l) => l.label) };
  }
  if (withAccounts) try {
    const ledger = openLedger();
    const at = new Date(now);
    s.accounts = defaultAgents().map((a) => {
      const l = a.fixedEnv.CODEX_HOME ? readCodexLimits(a.id, a.fixedEnv.CODEX_HOME) : ledger.limits(a.id);
      const [five, week] = [usedNow(l?.primary, at), usedNow(l?.secondary, at)];
      const full = [l?.primary, l?.secondary].filter((w) => w && (usedNow(w, at) ?? 0) >= 95).map((w) => w!.resetsAt * 1000);
      return { id: a.id, five, week, ...(full.length ? { opens: Math.max(...full) } : {}) };
    });
  } catch {
    /* setup is not done yet */
  }
  return JSON.parse(redactSecrets(JSON.stringify(s)).text) as PanelState;
}

/** One line for each project: what runs comes first, then what waits for the owner, then the newest. */
function overview(repos: string[]) {
  return repos.map((repo) => {
    const s = panelState(repo, Date.now(), false);
    return { id: idOf(repo), name: s.project, running: s.running, done: s.parts.filter((p) => p.state === 'bitti').length, of: s.parts.length, waits: s.owner.length > 0 || !!readDraft(repo), at: lastAt(repo) };
  }).sort((a, b) => Number(b.running) - Number(a.running) || Number(b.waits) - Number(a.waits));
}

const readSet = (repo: string, job: string): string => settingsFor(repo).answers.set?.[job] ?? '';

/** What the owner can change on the page. */
export function choices(repo: string) {
  const [draft, agreed] = [readDraft(repo), readNeeds(repo)];
  const n = draft ?? agreed;
  return {
    rev: needsRev(repo), state: draft ? 'taslak' : agreed ? 'onayli' : 'yok', core: [...CORE], names: JOB_NAMES,
    needs: n ?? ({ version: 1, kind: '', users: '', criteria: criteriaFor(repo), jobs: Object.keys(JOB_NAMES).map((id) => ({ id: id as keyof typeof JOB_NAMES, needed: true, what: '' })), skip: [], open: [] } satisfies Needs),
  };
}

const MAX_BODY = 64 * 1024;
async function body(req: IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> {
  let text = '';
  for await (const part of req) {
    text += part;
    if (text.length > max) throw new NeedsError('what was sent is too long');
  }
  try {
    return Object(JSON.parse(text)) as Record<string, unknown>;
  } catch {
    throw new NeedsError('what was sent cannot be read');
  }
}

/** The page of every project; `first` is the one a request without a project means. */
export async function openPanel(first: string, o: { port: number; phone?: Outside; /** Told when the phone's address changes. */ onPhone?: (a: Address) => void; /** Injected for tests. */ find?: () => Promise<Found[]> }): Promise<{ url: string; /** Where the phone's side listens, for tests. */ phonePort?: () => number | undefined; close(): void }> {
  if (!existsSync(first)) throw new Error(`${first} does not exist`);
  let hosts: string[] = [];
  // Asking the CLIs what they offer takes seconds and costs no tokens; once per page server is enough.
  let found: Promise<Found[]> | undefined;
  const models = () => (found ??= (o.find ?? (() => detect({ tryAccounts: false })))().catch((e) => { found = undefined; throw e; }));
  let line: Promise<unknown> = Promise.resolve();
  let address: Address = {};
  const phone = () => ({ on: !!o.phone, set: hasPassword(), min: MIN_PASSWORD, phones: phonesIn(), ...address });
  const change = async (repo: string, url: string, b: Record<string, unknown>): Promise<unknown> => {
    if (url === '/sifre') { await setPassword(b.password); await goOut(); return phone(); }
    if (url === '/telefonlari-cikar') { forgetPhones(); return phone(); }
    if (url === '/ihtiyac') {
      if (b.rev !== needsRev(repo)) throw new NeedsError('the list changed meanwhile; the page was refreshed, look again');
      approve(repo, b.needs);
      return choices(repo);
    }
    const { job, value } = b;
    // One known job and one value: nothing else of the settings can be written in the same line.
    const row = jobChoices(repo, await models()).find((r) => r.id === job);
    const pick = row?.options.find((x) => x.value === value);
    if (!pick) throw new SettingsError('there is no such choice for this job');
    if (pick.over && b.sure !== true) throw new SettingsError(`this model is outside your limits (${pick.over}); you have to agree first`);
    const many = job === 'kod' && value !== 'sohbet' && value !== 'oneri' ? /\*\d$/.exec(readSet(repo, 'kod'))?.[0] ?? '' : '';
    await projectModels(repo, { words: `${job}=${value}${many}`, save: true, find: models, say: () => {}, ...(pick.over ? { allow: [String(job), String(value)] as [string, string] } : {}) });
    return jobChoices(repo, await models());
  };
  const answerTo = (outside: boolean): RequestListener => (req, res) => {
    const at = new URL(req.url ?? '/', 'http://x');
    const head = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
    // Another site that points its own name at this computer must not read the page.
    if (!(outside ? [o.phone!.host] : hosts).includes(req.headers.host ?? '') || !['GET', 'POST'].includes(req.method ?? '')) { res.writeHead(403, head).end(); return; }
    if (at.pathname === '/icon.png') { res.writeHead(200, { ...head, 'content-type': 'image/png' }).end(readFileSync(ICON)); return; }
    const json = (code: number, x: unknown) => { res.writeHead(code, { ...head, 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(x)); };
    const failed = (e: Error) => { if (!res.headersSent) json(e instanceof NeedsError || e instanceof SettingsError ? 409 : 500, { error: e instanceof NeedsError || e instanceof SettingsError ? e.message : 'it failed; see the error in the terminal' }); };
    const wanted = at.searchParams.get('p');
    const repo = wanted === null ? first : projects(first).find((p) => idOf(p) === wanted);
    const origin = `${outside ? 'https' : 'http'}://${req.headers.host}`;
    const ours = req.headers.origin === origin && /^application\/json\b/.test(req.headers['content-type'] ?? '');
    if (outside && !isIn(req.headers.cookie)) {
      if (req.method === 'POST' && at.pathname === '/giris' && ours) {
        body(req, 1_024).then((b) => login(b.password)).then((r) => {
          if ('token' in r) { res.setHeader('set-cookie', cookieFor(r.token)); json(200, {}); } else if ('waitMs' in r) json(429, { error: `Too many tries; try again ${r.waitMs < 60_000 ? 'in a moment' : `in ${Math.ceil(r.waitMs / 60_000)} minutes`}` });
          else json(401, { error: 'Wrong password' });
        }).catch(failed);
      } else if (req.method === 'GET' && at.pathname === '/') res.writeHead(200, { ...head, 'content-type': 'text/html; charset=utf-8' }).end(readFileSync(DOOR));
      else res.writeHead(401, head).end();
      return;
    }
    if (!repo) { res.writeHead(404, head).end(); return; }
    if (req.method === 'POST') {
      // A page of another site can send here but cannot claim this origin, nor this type without asking first.
      // The password is set on this computer only.
      if (!ours || !['/ihtiyac', '/model', ...(outside ? [] : ['/sifre', '/telefonlari-cikar'])].includes(at.pathname)) { res.writeHead(403, head).end(); return; }
      // One at a time: two saves at once would read the same old state.
      line = line.then(async () => json(200, await change(repo, at.pathname, await body(req)))).catch(failed);
      return;
    }
    if (at.pathname === '/modeller') { models().then((f) => json(200, jobChoices(repo, f))).catch(failed); return; }
    try {
      if (at.pathname === '/') res.writeHead(200, { ...head, 'content-type': 'text/html; charset=utf-8' }).end(readFileSync(PAGE));
      else if (at.pathname === '/how') res.writeHead(200, { ...head, 'content-type': 'text/html; charset=utf-8' }).end(readFileSync(HOW));
      else if (at.pathname === '/durum') res.writeHead(200, { ...head, 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(panelState(repo)));
      else if (at.pathname === '/ihtiyac') json(200, choices(repo));
      else if (at.pathname === '/projeler') json(200, overview(projects(first)));
      else if (at.pathname === '/telefon' && !outside) json(200, phone());
      else res.writeHead(404, head).end();
    } catch {
      if (!res.headersSent) res.writeHead(500, head);
      res.end();
    }
  };
  const server = createServer(answerTo(false));
  const listen = (port: number, server_ = server, at = '127.0.0.1') => new Promise<number>((done, fail) => {
    server_.once('error', fail);
    server_.listen(port, at, () => { server_.removeListener('error', fail); done((server_.address() as { port: number }).port); });
  });
  let port: number;
  try {
    port = await listen(o.port);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    port = await listen(0); // another project's page already sits there
  }
  hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  let away: ReturnType<typeof createServer> | undefined;
  let stop: (() => void) | undefined;
  let closed = false;
  // Its own port, so nothing that comes from outside can reach the side without a password.
  const goOut = async (): Promise<void> => {
    if (!o.phone || !hasPassword() || closed || (away && !address.error)) return;
    if (!away) {
      away = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, answerTo(true));
      away.maxConnections = 60;
      await listen(0, away);
    }
    stop?.();
    address = {};
    stop = o.phone.start((away.address() as { port: number }).port, (a) => { address = a; o.onPhone?.(a); });
  };
  await goOut();
  return {
    url: `http://127.0.0.1:${port}/`, phonePort: () => (away?.address() as { port: number } | null | undefined)?.port,
    close: () => { closed = true; stop?.(); for (const x of [server, away]) { x?.closeAllConnections(); x?.close(); } },
  };
}
