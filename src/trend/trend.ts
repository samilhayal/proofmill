// What people pick right now: store charts, new repositories, Hacker News and Product Hunt, saved
// once a day so that what rises can be computed instead of guessed. No model is called and nothing
// about the project is sent: only public lists are read. Screens of the apps that do well are
// downloaded for the design research, which looks at them instead of reading about them.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** Shared by every project on this machine: the longer it runs, the better it sees what rises. */
export const TREND_DIR = path.join(ROOT, '.proofmill', 'trend');
const KEEP_DAYS = 90;
const NEW_DAYS = 90;
const TIMEOUT_MS = 15_000;
const MAX_IMAGE = 4_000_000;

/** Kinds of apps, by the store's own numbers. */
export const GENRES: Record<string, number> = {
  games: 6014, health: 6013, education: 6017, entertainment: 6016, finance: 6015, productivity: 6007, social: 6005, lifestyle: 6012, photo: 6008, food: 6023, travel: 6003, music: 6011, shopping: 6024, sports: 6004, news: 6009, utilities: 6002, books: 6018,
};

export interface ChartApp { id: string; name: string; kind: string; released: string; url: string }
export interface Snapshot {
  at: string;
  /** "us/6014" → the chart, best first. "us/0" is the whole store. */
  charts: Record<string, ChartApp[]>;
  repos: { name: string; stars: number; about: string; url: string }[];
  news: { title: string; points: number; url: string }[];
  launches: { title: string; url: string }[];
  /** Sources that did not answer. */
  missing: string[];
}

type Get = typeof fetch;
async function read(get: Get, url: string, redirect: 'follow' | 'error' = 'follow'): Promise<Response> {
  const r = await get(url, { redirect, signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': 'Mozilla/5.0 (trend list)' } });
  if (!r.ok) throw new Error(`${r.status}`);
  return r;
}

/** The body, or undefined as soon as it is longer than `max`. */
async function upTo(r: Response, max: number): Promise<Buffer | undefined> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const p of (r.body ?? []) as AsyncIterable<Uint8Array>) {
    n += p.length;
    if (n > max) return undefined; // leaving the loop cancels the download
    parts.push(p);
  }
  return Buffer.concat(parts);
}

interface FeedEntry { 'im:name': { label: string }; id: { label: string; attributes: { 'im:id': string } }; category: { attributes: { label: string } }; 'im:releaseDate'?: { label: string } }

async function chart(get: Get, country: string, genre: number): Promise<ChartApp[]> {
  const j = await (await read(get, `https://itunes.apple.com/${country}/rss/topfreeapplications/limit=100${genre ? `/genre=${genre}` : ''}/json`)).json() as { feed: { entry?: FeedEntry[] } };
  return (j.feed.entry ?? []).map((e) => ({ id: e.id.attributes['im:id'], name: e['im:name'].label, kind: e.category.attributes.label, released: (e['im:releaseDate']?.label ?? '').slice(0, 10), url: e.id.label.split('?')[0] }));
}

const plain = (s: string) => s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();

export async function takeSnapshot(genres: number[], countries: string[], get: Get = fetch, now = new Date()): Promise<Snapshot> {
  const s: Snapshot = { at: now.toISOString(), charts: {}, repos: [], news: [], launches: [], missing: [] };
  const day = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10);
  const jobs: [string, () => Promise<void>][] = countries.flatMap((c) => [0, ...genres].map((g): [string, () => Promise<void>] => [`App Store ${c}/${g}`, async () => { s.charts[`${c}/${g}`] = await chart(get, c, g); }]));
  jobs.push(['GitHub', async () => {
    const j = await (await read(get, `https://api.github.com/search/repositories?q=created:%3E${day(60)}&sort=stars&per_page=25`)).json() as { items: { full_name: string; stargazers_count: number; description: string | null; html_url: string }[] };
    s.repos = j.items.map((r) => ({ name: r.full_name, stars: r.stargazers_count, about: plain(r.description ?? '').slice(0, 160), url: r.html_url }));
  }], ['Hacker News', async () => {
    const j = await (await read(get, 'https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30')).json() as { hits: { title: string; points: number; objectID: string }[] };
    s.news = j.hits.map((h) => ({ title: plain(h.title), points: h.points, url: `https://news.ycombinator.com/item?id=${h.objectID}` }));
  }], ['Product Hunt', async () => {
    const xml = await (await read(get, 'https://www.producthunt.com/feed')).text();
    s.launches = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => ({ title: plain(/<title>([\s\S]*?)<\/title>/.exec(m[1])?.[1] ?? ''), url: /<link[^>]*href="(https:\/\/www\.producthunt\.com\/[^"]+)"/.exec(m[1])?.[1] ?? '' })).filter((x) => x.title && x.url).slice(0, 30);
  }]);
  await Promise.all(jobs.map(async ([name, fn]) => { try { await fn(); } catch { s.missing.push(name); } }));
  s.missing.sort();
  return s;
}

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.json$/;
export function snapshots(dir = TREND_DIR): Snapshot[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => DAY_FILE.test(f)).sort().flatMap((f) => {
    try {
      return [JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Snapshot];
    } catch {
      return []; // half written by a run that was cut off
    }
  });
}

/** Today's list, read again only when it lacks something asked for; lists older than three months are dropped. */
export async function today(o: { genres?: number[]; countries?: string[]; dir?: string; get?: Get; now?: Date } = {}): Promise<Snapshot> {
  const dir = o.dir ?? TREND_DIR;
  const now = o.now ?? new Date();
  const file = path.join(dir, `${now.toISOString().slice(0, 10)}.json`);
  const all = snapshots(dir);
  const old = all.at(-1);
  const have = old && old.at.slice(0, 10) === now.toISOString().slice(0, 10) ? old : undefined;
  // What was followed before is followed on, so it keeps its history.
  const followed = [...new Set(all.slice(-14).flatMap((s) => Object.keys(s.charts)))].map((k) => k.split('/') as [string, string]);
  const genres = [...new Set([...(o.genres ?? [6014]), ...followed.map(([, g]) => Number(g))])].filter(Boolean);
  const countries = [...new Set([...(o.countries ?? ['us', 'tr']), ...followed.map(([c]) => c)])];
  if (have && countries.every((c) => [0, ...genres].every((g) => have.charts[`${c}/${g}`]))) return have;
  const s = await takeSnapshot(genres, countries, o.get, now);
  if (have) {
    // What was read this morning is kept when its source does not answer now.
    s.charts = { ...have.charts, ...s.charts };
    for (const k of ['repos', 'news', 'launches'] as const) if (!s[k].length) Object.assign(s, { [k]: have[k] });
  }
  if (!Object.keys(s.charts).length && !s.repos.length && !s.news.length) return have ?? old ?? s; // offline: the last known list is better than none
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(s));
  renameSync(`${file}.tmp`, file);
  const oldest = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  for (const f of readdirSync(dir)) if (DAY_FILE.test(f) && f.slice(0, 10) < oldest) rmSync(path.join(dir, f), { force: true });
  return s;
}

export interface Riser extends ChartApp { rank: number; /** Places won since the older list; undefined when it was not in it. */ up?: number; fresh: boolean }

/** What climbed since the oldest list of the last two weeks, and what is both new and already in the chart. */
export function risers(list: Snapshot[], key: string, max = 12): Riser[] {
  const now = list.at(-1);
  const chartNow = now?.charts[key];
  if (!now || !chartNow) return [];
  const from = Date.parse(now.at) - 14 * 86_400_000;
  const then = list.slice(0, -1).find((s) => Date.parse(s.at) >= from && s.charts[key]?.length)?.charts[key];
  const was = new Map(then?.map((a, i) => [a.id, i + 1]));
  return chartNow.map((a, i): Riser & { score: number } => {
    const rank = i + 1;
    const before = was.get(a.id);
    const fresh = !!a.released && Date.parse(now.at) - Date.parse(a.released) < NEW_DAYS * 86_400_000;
    const up = then ? (before === undefined ? undefined : before - rank) : undefined;
    const climbed = then ? (before ?? 101) - rank : 0;
    return { ...a, rank, up, fresh, score: climbed + (fresh ? 101 - rank : 0) };
  }).filter((a) => a.score > 0).sort((a, b) => b.score - a.score).slice(0, max).map(({ score: _, ...a }) => a);
}

export interface StoreApp { id: string; name: string; rating: number; ratings: number; shots: string[]; url: string }
const imageHost = (u: string) => { try { const x = new URL(u); return x.protocol === 'https:' && x.hostname.endsWith('.mzstatic.com'); } catch { return false; } };

interface StoreRow { trackId: number; trackName: string; averageUserRating?: number; userRatingCount?: number; screenshotUrls?: string[]; trackViewUrl: string }
const storeApp = (r: StoreRow): StoreApp => ({ id: String(r.trackId), name: r.trackName, rating: Math.round((r.averageUserRating ?? 0) * 10) / 10, ratings: r.userRatingCount ?? 0, shots: (r.screenshotUrls ?? []).filter(imageHost), url: r.trackViewUrl.split('?')[0] });

/** Apps like ours that many people like, best known first. */
export async function searchStore(words: string, get: Get = fetch): Promise<StoreApp[]> {
  const j = await (await read(get, `https://itunes.apple.com/search?term=${encodeURIComponent(words)}&entity=software&country=us&limit=25`)).json() as { results: StoreRow[] };
  return j.results.map(storeApp).filter((a) => a.shots.length && a.rating >= 4).sort((a, b) => b.ratings - a.ratings);
}

export async function lookUp(ids: string[], get: Get = fetch): Promise<StoreApp[]> {
  if (!ids.length) return [];
  const j = await (await read(get, `https://itunes.apple.com/lookup?id=${ids.map((i) => i.replace(/\D/g, '')).join(',')}&country=us`)).json() as { results: StoreRow[] };
  return j.results.map(storeApp).filter((a) => a.shots.length);
}

export interface Shot { file: string; name: string; app: string; url: string; why: string }

/** Downloads the first screens of these apps, `each` per app, until `max`. */
export async function fetchShots(apps: (StoreApp & { why: string })[], dir: string, o: { each?: number; max?: number; get?: Get } = {}): Promise<Shot[]> {
  const get = o.get ?? fetch;
  const picked = apps.flatMap((a, n) => a.shots.slice(0, o.each ?? 2).map((u, i) => ({ a, u: u.replace(/\/\d+x\d+bb\.(\w+)$/, '/600x1200bb.$1'), name: `${n + 1}-${a.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'app'}-${i + 1}.jpg` }))).slice(0, o.max ?? 8);
  // A folder of its own: another project's research may be downloading at this moment.
  mkdirSync(dir, { recursive: true });
  for (const d of readdirSync(dir)) if (/^p-/.test(d) && Date.now() - statSync(path.join(dir, d)).mtimeMs > 2 * 86_400_000) rmSync(path.join(dir, d), { recursive: true, force: true });
  dir = mkdtempSync(path.join(dir, 'p-'));
  const out = await Promise.all(picked.map(async ({ a, u, name }): Promise<Shot | undefined> => {
    try {
      const r = await read(get, u, 'error'); // only the store's own picture host, never where it points on
      if (!/^image\//.test(r.headers.get('content-type') ?? '')) return undefined;
      const b = await upTo(r, MAX_IMAGE);
      if (!b?.length) return undefined;
      const file = path.join(dir, name);
      writeFileSync(file, b);
      return { file, name, app: a.name, url: a.url, why: a.why };
    } catch {
      return undefined;
    }
  }));
  return out.filter((x): x is Shot => !!x);
}

export interface TrendPack { text: string; shots: Shot[]; missing: string[] }

/**
 * The material of a design research: what rises in this kind of app, what is new, and screens of the
 * well-liked apps like ours and of the ones that rise. `like`: a few English words for the store search.
 */
export async function trendPack(o: { like?: string; genre?: number; dir?: string; get?: Get; now?: Date; pictures?: boolean } = {}): Promise<TrendPack> {
  const dir = o.dir ?? TREND_DIR;
  const genre = o.genre ?? 0;
  const snap = await today({ genres: genre ? [genre] : undefined, dir, get: o.get, now: o.now });
  const list = snapshots(dir);
  const up = ['us', 'tr'].map((c) => ({ c, rows: risers(list, `${c}/${genre}`) }));
  const line = (a: Riser) => `- ${a.name} (${a.kind}): #${a.rank}${a.up ? `, ${a.up > 0 ? '+' : ''}${a.up} places` : ''}${a.fresh ? `, new (${a.released})` : ''} ${a.url}`;
  const missing = [...snap.missing];
  let shots: Shot[] = [];
  if (o.pictures !== false) {
    try {
      const alike = o.like ? (await searchStore(o.like, o.get)).slice(0, 2).map((a) => ({ ...a, why: `well liked, like ours (${a.rating} from ${a.ratings} ratings)` })) : [];
      const ids = up[0].rows.map((r) => r.id).filter((id) => !alike.some((a) => a.id === id)).slice(0, 4 - alike.length + 2);
      const rising = (await lookUp(ids, o.get)).slice(0, 4 - alike.length).map((a) => ({ ...a, why: 'rising in the store now' }));
      shots = await fetchShots([...alike, ...rising], path.join(dir, 'ekran'), { get: o.get });
    } catch {
      missing.push('App Store screens');
    }
  }
  const days = new Set(list.slice(-14).map((s) => s.at.slice(0, 10))).size;
  const text = [
    `Lists of ${snap.at.slice(0, 10)}${days < 3 ? ' (few days saved so far: "new" is certain, "places won" is not known yet)' : `, compared over ${days} saved days`}`,
    ...up.filter((x) => x.rows.length).flatMap((x) => ['', `Rising in the App Store, ${x.c.toUpperCase()}:`, ...x.rows.map(line)]),
    ...(snap.launches.length ? ['', 'New on Product Hunt:', ...snap.launches.slice(0, 12).map((x) => `- ${x.title} ${x.url}`)] : []),
    ...(snap.repos.length ? ['', 'New repositories with the most stars:', ...snap.repos.slice(0, 12).map((x) => `- ${x.name} (${x.stars}): ${x.about}`)] : []),
    ...(snap.news.length ? ['', 'Hacker News now:', ...snap.news.slice(0, 12).map((x) => `- ${x.title} (${x.points}) ${x.url}`)] : []),
  ].join('\n');
  return { text, shots, missing };
}
