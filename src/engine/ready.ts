// `proofmill tam`: is this a finished product or a first try? Every line is measured by the engine or
// proven by a robot flow; what a model says about its own work counts for nothing here. A line may be
// waived with a reason only where an app can honestly do without it, and the owner reads that reason.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { COMPUTER } from '../gates/fault.ts';
import { loadGates, runGate, type Gate, type GateResult } from '../gates/gates.ts';
import { loadPlay, play, PLAY_FILE, shotsOf, type PlayResult } from '../play/play.ts';
import { isClean, productOf } from '../play/product.ts';
import { TEST_FILE } from '../review/scans.ts';
import { CHOSEN, CHOSEN_HINT } from './design.ts';
import { Store } from '../store/db.ts';
import { readNeeds, WAIVABLE } from './needs.ts';
import { leftoverLine, leftovers, standing, type Leftover } from './leftover.ts';
import { passedNames, rulesIn, rulesWithoutTest } from './rules.ts';

export const READY_FILE = 'docs/proofmill/tam-urun.md';
const RESULT = path.join('.proofmill', 'tam.json');
const LOOK = path.join('.proofmill', 'ekran.json');

export type LineState = 'tamam' | 'eksik' | 'muaf' | 'senin';
export interface ReadyLine { id: string; label: string; state: LineState; note: string }
export interface Ready { ok: boolean; commit: string; product?: string; lines: ReadyLine[]; /** Findings of the reviews that still have to be fixed; not kept in the file. */ unfixed?: Leftover[] }

const STATES: [id: string, label: string][] = [
  ['durum-ilk-acilis', 'İlk açılış'], ['durum-bos', 'Boş ekran'], ['durum-yukleniyor', 'Beklerken'], ['durum-hata', 'Hata'], ['durum-cevrimdisi', 'İnternet yokken'],
];
/** An app without a network has no slow, failed or offline screen; not every app goes to a store. */
const MAY_WAIVE = new Set<string>(WAIVABLE);

const git = (repo: string, args: string[]) => spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).stdout ?? '';
export const headOf = (repo: string): string => git(repo, ['rev-parse', 'HEAD']).trim();
/** The product, and the papers it is measured by: a new rule or a taken back excuse asks for a new check. */
const basisOf = (repo: string): string | undefined => {
  const product = productOf(repo);
  const papers = ['plan.md', 'tasarim.md', 'tam-urun.md'].map((f) => { try { return readFileSync(path.join(repo, 'docs/proofmill', f), 'utf8'); } catch { return ''; } });
  return product && createHash('sha256').update(JSON.stringify([product, ...papers, ...(readNeeds(repo)?.skip ?? [])])).digest('hex');
};

/** What the owner agreed to leave out, and the "- gizlilik: gerekmez, çünkü ..." lines of the project. */
export function waivers(repo: string): Map<string, string> {
  const file = path.join(repo, READY_FILE);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  return new Map([...(readNeeds(repo)?.skip ?? []).map((s): [string, string] => [s.id, s.why]), ...[...text.matchAll(/^\s*-\s*([a-z-]+):\s*gerekmez,?\s*(?:çünkü\s*)?(\S.{5,})$/gmu)].filter((m) => MAY_WAIVE.has(m[1])).map((m): [string, string] => [m[1], m[2].trim()])]);
}

/** The look belongs to the files whose screens were looked at; pictures of an older build are no look at this one. */
export function noteLook(repo: string, ok: boolean): void {
  const product = productOf(repo);
  if (!product || product !== shotsOf(repo)) return;
  mkdirSync(path.join(repo, '.proofmill'), { recursive: true });
  writeFileSync(path.join(repo, LOOK), JSON.stringify({ product, ok }));
}

const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
};

/** What `tam` found for these very files; undefined when it has not been asked since. */
export function readyNow(repo: string): Ready | undefined {
  const r = readJson<Ready>(path.join(repo, RESULT));
  return r?.product && r.product === basisOf(repo) ? r : undefined;
}

interface Expo { expo?: { icon?: string; name?: string; version?: string; splash?: unknown; plugins?: unknown[]; ios?: { bundleIdentifier?: string }; android?: { package?: string } } }

export async function readyCheck(repo: string, o: { say?: (l: string) => void; play?: (repo: string) => Promise<PlayResult>; /** The project, when `repo` is a copy that goes away. */ keepIn?: string; /** The project's records; read from its folder when absent. */ store?: Store } = {}): Promise<Ready> {
  const say = o.say ?? (() => {});
  const lines: ReadyLine[] = [];
  const skip = waivers(repo);
  const add = (id: string, label: string, good: boolean, note: string) => {
    const why = skip.get(id);
    lines.push({ id, label, state: good ? 'tamam' : why ? 'muaf' : 'eksik', note: good ? note : why ?? note });
  };
  const files = git(repo, ['ls-files']).split('\n').filter(Boolean);
  const text = (f: string) => { try { return readFileSync(path.join(repo, f), 'utf8'); } catch { return ''; } };
  const docs = (f: string) => text(`docs/proofmill/${f}`);

  const clean = isClean(repo);
  add('commit', 'Bütün değişiklikler kayıtlı', clean, clean ? 'çalışma klasörü temiz' : 'commit edilmemiş değişiklik var; ölçülen ile teslim edilen aynı olmaz');
  add('yon', 'Tasarım yönü seçildi', CHOSEN.test(docs('tasarim.md')), CHOSEN.test(docs('tasarim.md')) ? 'kullanıcının seçimi yazılı' : `yazılı değil; ${CHOSEN_HINT}`);

  let robot: PlayResult | undefined;
  const hasPlay = existsSync(path.join(repo, PLAY_FILE));
  if (!hasPlay) add('robot', 'Robot bütün ekran boylarında', false, `${PLAY_FILE} yok; robot hiçbir ekranı denemedi`);
  else {
    say('robot bütün ekran boylarında oynuyor');
    let r: PlayResult;
    try {
      r = await (o.play ?? ((d) => play(d, { whole: true })))(repo);
    } catch (e) {
      r = { ok: false, problems: [(e as Error).message.split('\n')[0]], notes: [], shots: [], taps: 0 };
    }
    robot = r;
    add('robot', 'Robot: her ekran boyu, erişilebilirlik, açılış hızı', r.ok, r.ok ? `${r.shots.length} ekran, sorun yok` : `${r.problems.length} sorun: ${r.problems.slice(0, 4).join(' | ')}`);
    const c = (() => { try { return loadPlay(repo); } catch { return undefined; } })();
    add('az-yazi', 'Ekran başına yazı ölçülüyor', !!c?.words, c?.words ? `en çok ${c.words.max} kelime` : `sınır yok; ${PLAY_FILE}: "words": {"max": 45}`);
    for (const [id, label] of STATES) {
      const f = c?.flows.find((x) => x.name === id);
      // A flow with the right name that never makes the state proves nothing.
      const need = { 'durum-yukleniyor': ['slow'], 'durum-hata': ['fail'], 'durum-cevrimdisi': ['offline'] }[id];
      // What the user sees has to be checked after the state is made, not before, and while it lasts.
      const made = f && need ? f.steps.findIndex((s) => 'net' in s && need.includes(s.net)) : 0;
      const after = f?.steps.slice(made + (need ? 1 : 0)) ?? [];
      const over = need ? after.findIndex((s) => 'net' in s) : -1;
      const real = made >= 0 && (over < 0 ? after : after.slice(0, over)).some((s) => 'expect' in s);
      const broke = r.problems.some((p) => p.includes(`· ${id}:`));
      add(id, `Durum: ${label}`, real && !broke, !f ? `robot akışı yok ("${id}")` : !real ? `akış bu durumu göstermiyor (${need ? `{"net":"${need[0]}"} adımı ve ` : ''}ardından bir "expect" gerekir)` : broke ? 'akış geçmiyor' : 'robot gösterdi');
    }
  }
  say('denemeler koşuyor');
  const gates = loadGates(repo);
  const measure = (g: Gate) => { const r = runGate(repo, g); return r.fault ? runGate(repo, g) : r; };
  // The robot has already played every flow, in more sizes than its own check does.
  const runs = new Map<string, GateResult>(gates.map((g) => [g.name, g.kind === 'play' && robot ? { gate: g.name, kind: g.kind, ok: robot.ok, exitCode: robot.ok ? 0 : 1, text: '', stateId: '', valid: true, ...(robot.ok ? {} : { reason: 'robot sorun buldu' }) } : measure(g)]));
  const red = [...runs].filter(([, r]) => !r.ok);
  add('denemeler', 'Bütün denemeler', gates.length > 0 && !red.length, red.length ? red.map(([n, r]) => `${n}: ${r.fault ? `${COMPUTER} olabilir (${r.fault}): ` : ''}${(r.reason ?? 'geçmiyor').split('\n')[0]}`).join('; ') : gates.length ? `${gates.length} kontrol geçiyor` : 'hiç deneme yok');
  const rules = rulesIn(repo);
  const passed = passedNames(repo, gates, runs, files.filter((f) => TEST_FILE.test(f)));
  const bare = rulesWithoutTest(rules, passed);
  add('kurallar', 'Planın her kuralı denendi', rules.length > 0 && !bare.length, !rules.length ? 'planda numaralı kural yok' : bare.length ? `geçen denemesi olmayan: ${bare.map((r) => r.id).join(', ')}` : `${rules.length} kural`);

  const found = standing(openFindings(repo, o.keepIn ?? repo, o.store), passed);
  // What only the owner can settle does not hold up the work, unless it is serious.
  const waits = found.owner.filter((f) => f.severity === 'critical' || f.severity === 'high');
  const todo = [found.unsorted.length && `${found.unsorted.length} bulguya bakılmadı (kalan)`, found.unfixed.length && `${found.unfixed.length} bulgu düzeltilmedi: ${found.unfixed.slice(0, 4).map((f) => f.tag).join(', ')}`, waits.length && `${waits.length} ciddi bulgu kullanıcının kararını bekliyor`].filter(Boolean);
  add('kalan', 'Denetimden kalan bulgular', !todo.length, todo.length ? todo.join('; ') : 'açık bulgu yok');
  lines.push(...found.owner.map((f) => ({ id: 'kalan-karar', label: 'Kararını bekleyen bulgu', state: 'senin' as const, note: leftoverLine(f) })));
  if (found.left.length) lines.push({ id: 'kalan-birakilan', label: 'Bilerek bırakılan küçük bulgular', state: 'muaf', note: found.left.map(leftoverLine).join(' | ') });

  const look = readJson<{ product: string; ok: boolean }>(path.join(repo, LOOK));
  const seen = !!look?.product && look.product === productOf(repo);
  add('bakis', 'Başka model ekranlara baktı', seen && look!.ok, !seen ? 'bu sürümün ekranlarına bakılmadı: look' : look!.ok ? 'ciddi madde yok' : 'ciddi madde var: docs/proofmill/ekran-incelemesi.md');

  // Tests and notes may say anything; what ships may not hold leftovers.
  const shipped = files.filter((f) => /\.(ts|tsx|js|jsx|mjs|html|vue|svelte)$/.test(f) && !TEST_FILE.test(f) && !/(^|\/)(docs|scripts|test|tests|e2e)\//.test(f));
  const left = shipped.filter((f) => /lorem ipsum|\b(TODO|FIXME|coming soon|placeholder text)\b|çok yakında/i.test(text(f)));
  add('artik', 'Yarım iş izi yok', !left.length, left.length ? `yarım iş izi: ${left.slice(0, 5).join(', ')}` : 'TODO, "yakında" ya da örnek yazı yok');

  const app = readJson<Expo>(path.join(repo, 'app.json'))?.expo;
  const there = (f: string | undefined) => !!f && existsSync(path.join(repo, f));
  if (app) {
    add('ikon', 'Uygulama ikonu', there(app.icon), there(app.icon) ? app.icon! : 'app.json "icon" yok ya da dosyası eksik');
    const splash = !!app.splash || JSON.stringify(app.plugins ?? []).includes('expo-splash-screen');
    const missing = [!app.name && 'ad', !app.version && 'sürüm', !app.ios?.bundleIdentifier && !app.android?.package && 'uygulama kimliği', !splash && 'açılış ekranı'].filter(Boolean);
    add('kimlik', 'Uygulama kimliği', !missing.length, missing.length ? `app.json eksik: ${missing.join(', ')}` : `${app.name} ${app.version}`);
  } else {
    const pages = files.filter((f) => /\.html$|(^|\/)(layout|_document|_app|root)\.[jt]sx?$|(^|\/)metadata\./.test(f)).map(text).join('\n');
    const icon = /rel=["'][^"']*icon/.test(pages) || files.some((f) => /(^|\/)(favicon|icon)\.(ico|svg|png)$/.test(f));
    add('ikon', 'Site ikonu', icon, icon ? 'var' : 'sekme ikonu yok');
    const missing = [!/<html[^>]*\blang=/.test(pages) && 'dil (lang)', !/name=["']viewport["']|viewport/.test(pages) && 'viewport', !/og:image|openGraph/.test(pages) && 'paylaşım resmi (og:image)'].filter(Boolean);
    add('kimlik', 'Sayfa kimliği', !missing.length, missing.length ? `eksik: ${missing.join(', ')}` : 'dil, viewport, paylaşım resmi var');
  }
  const privacy = files.filter((f) => /(privacy|gizlilik)[^/]*\.(md|html|tsx?|jsx?)$|(privacy|gizlilik)\//i.test(f) && !TEST_FILE.test(f));
  add('gizlilik', 'Gizlilik sayfası', !!privacy.length, privacy[0] ?? 'yok');
  if (app) {
    const store = files.filter((f) => /^(store|magaza|docs\/proofmill\/magaza)\/.*\.(png|jpe?g)$/i.test(f));
    add('magaza', 'Mağaza resimleri', store.length >= 3, store.length >= 3 ? `${store.length} resim` : `${store.length} resim var, en az 3 gerekir: docs/proofmill/magaza/`);
    lines.push({ id: 'telefon', label: 'Gerçek telefonda deneme', state: 'senin', note: 'robot bunu yapamaz' }, { id: 'onay', label: 'Mağaza onayı', state: 'senin', note: 'başvuruyu ve cevabı yalnız hesap sahibi verir' });
  }
  const out: Ready = { ok: lines.every((l) => l.state !== 'eksik'), commit: headOf(repo), product: basisOf(repo), lines };
  for (const home of new Set([repo, o.keepIn ?? repo])) {
    mkdirSync(path.join(home, '.proofmill'), { recursive: true });
    writeFileSync(path.join(home, RESULT), JSON.stringify(out, null, 2));
  }
  return { ...out, unfixed: found.unfixed };
}

/** A project without records has no reviews behind it; none are made for a look. */
function openFindings(repo: string, home: string, given?: Store): Leftover[] {
  if (given) return leftovers(given, repo);
  if (!existsSync(path.join(home, '.proofmill', 'state.db'))) return [];
  const store = Store.forProject(home);
  try {
    return leftovers(store, repo);
  } finally {
    store.close();
  }
}

const MARK: Record<LineState, string> = { tamam: '✓', eksik: '✗', muaf: '·', senin: '☐' };
export const readyText = (r: Ready): string[] => [
  ...r.lines.map((l) => `${MARK[l.state]} ${l.label}: ${l.state === 'muaf' ? 'gerekmez, ' : ''}${l.note}`),
  r.ok ? `tam ürün${r.lines.some((l) => l.state === 'senin') ? '; ☐ satırları kullanıcının adımı' : ''}${r.lines.some((l) => l.state === 'muaf') ? '; · satırlarındaki gerekçeleri kullanıcıya söyle' : ''}` : `${r.lines.filter((l) => l.state === 'eksik').length} eksik var; iş bitmiş sayılmaz`,
];
