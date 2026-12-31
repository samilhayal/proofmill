// `proofmill panel`: one page on this computer that shows how far the work is, who is doing what now,
// how full the accounts are and what happened last. It only reads: there is no button that starts or
// stops anything, no model is called, and nothing outside this computer can open it, unless the owner
// asks for `--phone`: then their own devices on their private Tailscale network can, and no one else.

import { existsSync, readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultAgents } from '../agents/registry.ts';
import { checkpoints, alive, type TaskCheckpoint, type TeamCheckpoint } from '../engine/checkpoint.ts';
import type { Ready } from '../engine/ready.ts';
import { AREAS, GOOD, readCard } from '../engine/score.ts';
import { CALL_TIMEOUT_MS } from '../router/budget.ts';
import { redactSecrets } from '../security/redact.ts';
import type { Store } from '../store/db.ts';
import { openLedger, readCodexLimits, usedNow } from '../store/ledger.ts';

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'panel.html');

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
  owner: string[];
  log: { at: number; text: string; ok: boolean }[];
}

const STEP: [RegExp, string][] = [
  [/^puan/, 'puanlıyor'], [/research-argue/, 'araştırmayı tartışıyor'], [/^research/, 'araştırıyor'], [/^idea/, 'fikri tartışıyor'], [/plan/, 'planı denetliyor'], [/^look/, 'ekranlara bakıyor'],
  [/accept|critic|test|repro/, 'denemeleri yazıyor'], [/review|rebut|security/, 'kodu denetliyor'], [/fix/, 'düzeltiyor'], [/produce/, 'kodu yazıyor'], [/make|image/, 'resim ya da yazı hazırlıyor'],
  [/takılan|çözemedi|eksikler|kıpırdamıyor/, 'nöbette, karar veriyor'], [/diagnos/, 'takılan işe bakıyor'],
];
const said = (step: string | null) => STEP.find(([re]) => re.test(step ?? ''))?.[1] ?? step ?? 'çalışıyor';
const utc = (s: string) => Date.parse(`${s.replace(' ', 'T')}Z`);
const readJson = <T>(file: string): T | undefined => { try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return undefined; } };

interface Live { pid: number; began: number; doing: string; sleepsUntil?: number; events: string[]; owner: string[]; parts: { id: string; state: string; ok: boolean; title: string }[] }
interface CallRow { step_key: string | null; agent_id: string; model: string | null; ok: number; duration_ms: number; error: string | null; at: string; status: string; task_id: number | null }

/** The process of a night run that is still at work here. */
export function nightPid(repo: string): number | undefined {
  const l = readJson<Live>(path.join(repo, '.proofmill', 'gece', 'canli.json'));
  return l && alive(l.pid) && !/^(bitti|durdu)/.test(l.doing) ? l.pid : undefined;
}

/** Everything the page shows, read fresh. A project the factory never worked in gives an empty page. */
export function panelState(repo: string, now = Date.now()): PanelState {
  const s: PanelState = { project: path.basename(repo), doing: 'iş yok', running: false, parts: [], now: [], accounts: [], scores: [], owner: [], log: [] };
  const live = readJson<Live>(path.join(repo, '.proofmill', 'gece', 'canli.json'));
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
      if (!s.parts.length) s.parts = single.map((t, i) => ({ id: `is-${i + 1}`, title: t.options.request.split('\n')[0].slice(0, 90), state: 'suruyor' as const }));
      s.running = night || open.length > 0;
      s.doing = night ? live!.doing : team ? 'parçalar yazılıyor' : single.length ? 'bir iş yapılıyor' : live?.doing ?? s.doing;

      const calls = db.prepare('SELECT step_key, agent_id, model, ok, duration_ms, error, at, status, task_id FROM calls ORDER BY id DESC LIMIT 60').all() as unknown as CallRow[];
      // A call that a killed process left behind would look busy for ever.
      const longest = CALL_TIMEOUT_MS.high + 2 * 60_000;
      const busy = calls.filter((c) => c.status === 'pending' && now - utc(c.at) < longest);
      s.now = busy.map((c) => ({ who: c.model ?? c.agent_id, what: said(c.step_key), since: utc(c.at) }));
      s.running ||= busy.length > 0;
      if (busy.length && s.doing === 'iş yok') s.doing = said(busy[0].step_key);
      s.log = calls.filter((c) => c.status !== 'pending').map((c) => ({ at: utc(c.at) + c.duration_ms, text: `${c.model ?? c.agent_id} · ${said(c.step_key)} · ${Math.max(1, Math.round(c.duration_ms / 60_000))} dk${c.ok ? '' : `: ${(c.error ?? 'olmadı').split('\n')[0].slice(0, 160)}`}`, ok: c.ok === 1 }));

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
    return { at: day.getTime() > now + 60_000 ? day.getTime() - 86_400_000 : day.getTime(), text: String(text), ok: !/hata|yok \(|okunamadı|edilmedi/.test(String(text)) };
  }));
  s.log.sort((a, b) => b.at - a.at);
  s.log = s.log.slice(0, 60);

  const card = readCard(repo);
  s.scores = card?.lines.map((l) => ({ name: AREAS[l.area][0], score: l.score, good: l.score >= GOOD })) ?? [];
  if (card) s.scoredAt = Date.parse(card.at);
  const ready = readJson<Ready>(path.join(repo, '.proofmill', 'tam.json'));
  if (ready?.lines) {
    const own = ready.lines.filter((l) => l.state !== 'senin');
    s.ready = { ok: ready.ok, version: ready.commit?.slice(0, 7), done: own.filter((l) => l.state !== 'eksik').length, of: own.length, missing: own.filter((l) => l.state === 'eksik').map((l) => l.label) };
  }
  try {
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

/** This computer's address on its owner's private Tailscale network (100.64.0.0/10); encrypted, reachable from anywhere. */
export function privateAddress(nets = networkInterfaces()): string | undefined {
  for (const [name, list] of Object.entries(nets)) {
    // Mobile providers hand out the same range, so the adapter has to be Tailscale's own.
    if (!/^(tailscale|utun)/i.test(name)) continue;
    for (const a of list ?? []) { const [x, y] = a.address.split('.').map(Number); if (a.family === 'IPv4' && x === 100 && y >= 64 && y < 128) return a.address; }
  }
  return undefined;
}

export async function openPanel(repo: string, o: { port: number; phone?: string }): Promise<{ url: string; phoneUrl?: string; close(): void }> {
  if (!existsSync(repo)) throw new Error(`${repo} does not exist`);
  let hosts: string[] = [];
  const answer: RequestListener = (req, res) => {
    const head = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
    // Another site that points its own name at this computer must not read the page.
    if (!hosts.includes(req.headers.host ?? '') || req.method !== 'GET') { res.writeHead(403, head).end(); return; }
    try {
      if (req.url === '/') res.writeHead(200, { ...head, 'content-type': 'text/html; charset=utf-8' }).end(readFileSync(PAGE));
      else if (req.url === '/durum') res.writeHead(200, { ...head, 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(panelState(repo)));
      else res.writeHead(404, head).end();
    } catch {
      if (!res.headersSent) res.writeHead(500, head);
      res.end();
    }
  };
  const server = createServer(answer);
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
  const away = o.phone ? createServer(answer) : undefined;
  const close = () => { for (const s of [server, away]) { s?.closeAllConnections(); s?.close(); } };
  if (away) {
    try {
      hosts.push(`${o.phone}:${await listen(port, away, o.phone)}`);
    } catch (e) {
      close();
      throw e;
    }
  }
  return { url: `http://127.0.0.1:${port}/`, ...(away ? { phoneUrl: `http://${o.phone}:${port}/` } : {}), close };
}
