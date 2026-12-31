// `proofmill setup`: look at the machine, show one table of who does what, save it on Enter. That one
// yes is also the standing permission for the calls in the table; work does not stop to ask again.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Family } from '../agents/types.ts';
import { loadRegistry, SKILL_CACHE, syncSkills } from '../skills/registry.ts';
import { detect, unsupported, type Found } from './detect.ts';
import { looser, refusal } from '../router/limits.ts';
import { change, FAMILY_NAME, HELP, jobTable, propose, shares } from './propose.ts';
import { hasSettings, projectFile, readSettings, settingsFor, settingsPath, SETUP, writeProjectModels, SettingsError, writeSettings, type Answers, type Settings } from './settings.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOGIN: Record<Found['cli'], string> = { claude: 'claude auth login', codex: 'codex login', agy: 'agy login' };
/** Only those that come from npm, which whoever runs this has. */
const INSTALL: Partial<Record<Found['cli'], string>> = { claude: 'npm install -g @anthropic-ai/claude-code', codex: 'npm install -g @openai/codex' };

export interface Talk {
  say: (line: string) => void;
  /** Undefined when the input ended. */
  ask: (question: string) => Promise<string | undefined>;
}

// ── What a person reads ──

function commandState(f: Found): string {
  if (f.works!.ok) return 'komut çalıştırıp dosya yazabiliyor';
  const n = f.works!.needsAdmin;
  if (n?.holder) return `yalnız metin işleri (test yazma, denetim); komut izni ${n.holder} hesabında ve Windows'ta aynı anda tek Codex hesabı alabiliyor`;
  if (n) return 'yalnız metin işleri; komut çalıştırması için Windows bir kez yönetici izni ister: node src/cli.ts doctor --izin';
  return `yalnız metin işleri; komut denemesi başarısız (${f.works!.reason.slice(0, 120)})`;
}

export function foundLines(found: Found[]): string[] {
  const other = unsupported();
  return [
    'Bu bilgisayarda bulunanlar (token harcanmadı)',
    ...found.map((f) => {
      const say = !f.installed ? `kurulu değil${INSTALL[f.cli] ? `; üyeliğin varsa: ${INSTALL[f.cli]}` : ''}` : !f.signedIn ? `giriş yapılmamış; giriş için: ${LOGIN[f.cli]}` : [
        'giriş var', f.plan && `paket: ${f.plan}`, f.models.length > 4 ? `${f.models.length} model` : f.models.join(', '),
        f.works && commandState(f), f.extra && `ek hesap, kendiliğinden kullanılmaz: hesap=+${f.id}`,
      ].filter(Boolean).join(' · ');
      return `  ${f.signedIn ? (f.extra ? '?' : '✓') : '✗'} ${f.id.padEnd(14)} ${FAMILY_NAME[f.family].padEnd(7)} ${say}`;
    }),
    ...(other.length ? [`  Kurulu ama Proofmill henüz kullanamıyor: ${other.join(', ')}`] : []),
  ];
}

const fmt = (n: number) => (n >= 1_000_000 ? `${String(n / 1_000_000).replace('.', ',')} milyon` : `${n / 1000} bin`);

export function settingsLines(s: Settings, found: Found[] = []): string[] {
  const rows = jobTable(s, found.filter((f) => f.works?.ok === false).map((f) => f.id));
  const width = Math.max(...rows.map((r) => r.label.length));
  const first = (family: Family) => s.accounts.find((a) => (a.cli === 'codex' ? 'gpt' : a.cli === 'agy' ? 'gemini' : 'claude') === family)!.id;
  const several = Object.keys(s.usage).length > 1;
  return [
    'Kim ne yapacak',
    ...rows.flatMap((r) => [`  ${r.id.padEnd(9)} ${r.label.padEnd(width)}  ${r.who}${r.backup ? `  (${r.backup})` : ''}`, ...(r.warn ? [`  ${' '.repeat(9)} ! ${r.warn}`] : [])]),
    ...(s.policy.oneFamily ? ['  Tek üyelik: her iş ayrı oturumda ve kendi modelinde yapılır. İkinci bir üyelik, başka ailenin gözü olduğu için denetimi güçlendirir.'] : []),
    '',
    'Ne kadar kullanılacak',
    ...shares(s.usage).map(({ family, usage, percent }) => {
      const cap = s.caps[first(family)];
      return `  ${FAMILY_NAME[family].padEnd(7)} ${String(typeof usage === 'number' ? `pay ${usage}` : usage).padEnd(7)} ${several ? `eşdeğer işlerde hedef %${percent} · ` : ''}${cap ? `hesap başına günde en çok ${cap.dailyCalls} çağrı ya da ${fmt(cap.dailyTokens)} token` : family === 'gpt' ? 'günlük sınır yok, hesabın gerçek doluluğu izlenir' : 'günlük sınır yok'}`;
    }),
    '',
    `Üst sınır (üstü sorulmadan kullanılmaz): ${s.answers.ceiling ?? 'yok'}`,
    `Hiç kullanılmayacak modeller: ${s.answers.ban?.join(', ') || 'yok'}`,
    `Yedek sırası: ${s.answers.backup?.join(', ') || 'önerilen sıra'}`,
    `Dokunulmayacak projeler: ${s.blockedProjects.join(', ') || 'yok'}`,
  ];
}

/** Earlier choices that no longer fit this machine (an account signed out, a model gone) are let go, and said. */
function stillFits(found: Found[], a: Answers, say: Talk['say']): Answers {
  let out: Answers = { ...a };
  const gone = (a.use ?? []).filter((id) => !found.some((f) => f.id === id && f.signedIn));
  if (gone.length) {
    say(`Eski kurulumdaki ${gone.join(', ')} artık kullanılamıyor; çıkarıldı.`);
    const left = a.use!.filter((id) => !gone.includes(id));
    out = { ...out, use: left.length ? left : undefined };
  }
  for (const [job, v] of Object.entries(a.set ?? {})) {
    try {
      propose(found, { use: out.use, set: { [job]: v } });
    } catch (e) {
      if (!(e instanceof SettingsError)) throw e;
      say(`Eski kurulumdaki ${job}=${v} artık geçerli değil; çıkarıldı.`);
      const { [job]: _, ...set } = out.set!;
      out = { ...out, set };
    }
  }
  return out;
}

/** One screen: Enter saves it, a line of changes redraws it, q leaves (undefined). */
export async function screen(found: Found[], start: Answers, t: Talk): Promise<Settings | undefined> {
  let a = start;
  let s = propose(found, a);
  settingsLines(s, found).forEach((l) => t.say(l));
  for (;;) {
    t.say(`\nEnter: böyle kur. Ayarı kaydeder, sohbete "proofmill" komutunu ekler, üç yöntem notunu GitHub'dan indirir.\n       Bundan sonra bu tablodaki çağrılar için ayrıca izin istenmez.\nDeğiştirmek için yaz; ${HELP}\nVazgeç: q`);
    const line = (await t.ask('> '))?.trim();
    if (line === undefined || /^(q|çık|vazgeç)$/i.test(line)) return undefined;
    if (!line) return s;
    try {
      const next = change(found, a, line);
      s = propose(found, next);
      const lines = settingsLines(s, found);
      a = next;
      t.say('');
      lines.forEach((l) => t.say(l));
    } catch (e) {
      if (!(e instanceof SettingsError)) throw e;
      t.say(`  ${e.message}`);
      s = propose(found, a);
    }
  }
}

/**
 * `proofmill modeller --repo DIR`: the models of one project, chosen when its development starts.
 * Without words it shows what holds now; with them, what would change; `save` keeps it.
 */
export async function projectModels(repo: string, o: { words?: string; save?: boolean; find?: () => Promise<Found[]>; say?: Talk['say']; /** Only the page sets this, after the owner saw the warning: "job" and the "family:model" over the limits. */ allow?: [string, string] } = {}): Promise<void> {
  const say = o.say ?? ((l: string) => console.log(l));
  const base = readSettings();
  const now = settingsFor(repo);
  let s = now;
  if (o.words || o.save) {
    const found = (await (o.find ?? (() => detect({ tryAccounts: false })))()).filter((f) => base.accounts.some((a) => a.id === f.id));
    if (/(^|\s)(yasak|blocked|hesap|accounts|kota|usage)=/.test(o.words ?? '')) throw new SettingsError(`hesaplar, kota ve yasak projeler yalnız kurulumda değişir: ${SETUP}`);
    const start = stillFits(found, { ...now.answers, use: base.accounts.map((a) => a.id), usage: base.answers.usage, block: base.blockedProjects }, say);
    const next = change(found, start, o.words ?? '');
    if (o.allow) next.allow = { ...next.allow, [o.allow[0]]: o.allow[1] };
    const freed = (base.answers.ban ?? []).filter((w) => !next.ban?.includes(w));
    if (freed.length) throw new SettingsError(`${freed.join(', ')} kurulumda yasaklanmış; yasağı yalnız kurulum kaldırır: ${SETUP}`);
    if (looser(next.ceiling, base.answers.ceiling)) throw new SettingsError(`kurulumdaki üst sınır ${base.answers.ceiling}; bir proje onu yalnız düşürebilir. Yükseltmek için: ${SETUP}`);
    s = propose(found, next);
  }
  settingsLines(s).forEach((l) => say(l));
  if (o.save) say(`\nBu proje için kaydedildi: ${writeProjectModels(repo, s, base)}`);
  else say(o.words ? '\nHenüz kaydedilmedi; aynı komuta --save ekle.' : existsSync(projectFile(repo)) ? '\nBu tablo bu proje için seçildi.' : '\nBu proje için seçim yapılmadı; kurulumdaki tablo geçerli.');
}

/** For every job of this project: who does it now and whom the owner may choose instead. What is banned or over the ceiling is shown with the reason. */
export function jobChoices(repo: string, found: Found[]): { id: string; label: string; who: string; now: string; options: { value: string; label: string; /** Why the owner has to say yes to it first. */ over?: string }[] }[] {
  const base = readSettings();
  const s = settingsFor(repo);
  const mine = found.filter((f) => base.accounts.some((a) => a.id === f.id) && f.signedIn);
  const start = stillFits(mine, { ...s.answers, use: base.accounts.map((a) => a.id), usage: base.answers.usage, block: base.blockedProjects }, () => {});
  const fits = (job: string, v: string, allow = false): boolean => {
    try {
      propose(mine, { ...start, set: { ...start.set, [job]: v }, allow: { ...start.allow, ...(allow ? { [job]: v } : {}) } });
      return true;
    } catch (e) {
      if (e instanceof SettingsError) return false;
      throw e;
    }
  };
  const limits = { ban: s.answers.ban, ceiling: s.answers.ceiling };
  const models = [...new Map(mine.flatMap((f) => f.models.map((m): [string, string] => [`${f.family}:${m}`, `${FAMILY_NAME[f.family]} · ${m}`])))];
  return jobTable(s).filter((r) => r.id !== 'fikir').map((r) => {
    const set = s.answers.set?.[r.id];
    // Only the code has a number of workers; the page changes who writes, not how many.
    const now = set?.replace(/\*\d$/, '') ?? 'oneri';
    const own = [...(['kod', 'kritik', 'metin', 'gorsel'].includes(r.id) ? [['sohbet', 'Bu sohbet']] : []), ...(r.id === 'gorsel' ? [['yok', 'Kapalı']] : []), ...models.filter(([v]) => fits(r.id, v, true))];
    const options = [['oneri', 'Önerilen'], ...own, ...(now !== 'oneri' && !own.some(([v]) => v === now) ? [[now, now]] : [])].map(([value, label]) => {
      const over = value.includes(':') && !fits(r.id, value) ? refusal(limits, { model: value.slice(value.indexOf(':') + 1), effort: 'low' }) ?? 'sınırın dışında' : undefined;
      return { value, label, ...(over ? { over } : {}) };
    });
    return { id: r.id, label: r.label, who: r.warn ? `${r.who} (${r.warn})` : r.who, now, options };
  });
}

// ── Saving ──

/** Where the CLI the owner talks to looks for personal skills; agy has no such folder. */
export function skillDir(chat: Family): string | undefined {
  if (chat === 'claude') return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'skills');
  return chat === 'gpt' ? path.join(process.env.PROOFMILL_AGENTS_DIR || path.join(os.homedir(), '.agents'), 'skills') : undefined;
}

/** Puts the chat command in `dir`; an own, different copy is kept beside it. */
export function installSkill(dir: string, root = ROOT): { file: string; kept?: string } {
  const text = readFileSync(path.join(root, 'skill', 'SKILL.md'), 'utf8').replaceAll('{{home}}', root);
  const file = path.join(dir, 'proofmill', 'SKILL.md');
  mkdirSync(path.dirname(file), { recursive: true });
  let kept: string | undefined;
  if (existsSync(file) && readFileSync(file, 'utf8') !== text) {
    kept = path.join(path.dirname(file), `eski-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`);
    copyFileSync(file, kept);
  }
  writeFileSync(file, text);
  return { file, kept };
}

function terminal(): Talk & { close: () => void } {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  return { say: (l) => console.log(l), close: () => rl.close(), ask: async (q) => { process.stdout.write(q); const r = await lines.next(); return r.done ? undefined : String(r.value); } };
}

export interface SetupOptions {
  /** Changes in the same words as on the screen. */
  words?: string;
  /** Save without asking (the chat already showed the table). */
  save?: boolean;
  find?: () => Promise<Found[]>;
  talk?: Talk;
  sync?: () => Promise<{ synced: string[]; skipped: string[]; failed: string[] }>;
}

/** Returns the process exit code. */
export async function runSetup(o: SetupOptions = {}): Promise<number> {
  const say = o.talk?.say ?? ((l: string) => console.log(l));
  say('Proofmill kurulumu\n\nHesaplara bakılıyor (en çok bir dakika, model çağrılmaz)…\n');
  const found = await (o.find ?? (() => detect({ tryAccounts: true })))();
  foundLines(found).forEach((l) => say(l));
  say('');
  if (!found.some((f) => f.signedIn)) {
    say("Proofmill'in en az bir hesaba ihtiyacı var. Yukarıdan üyeliğin olan birinin komutunu çalıştır, giriş yap, sonra bu kurulumu yeniden başlat.");
    return 1;
  }
  let before: Answers = {};
  if (hasSettings()) {
    try {
      const was = readSettings();
      // The list the engine obeys counts, also when the owner took a name out of it by hand.
      before = stillFits(found, { ...was.answers, block: was.blockedProjects }, say);
    } catch (e) {
      // The list of blocked projects would be lost with it, so a broken file is never replaced silently.
      if (e instanceof SettingsError) throw new SettingsError(`${e.message}\nDosyayı düzelt ya da kendin kaldır; dokunulmayacak projeler listesi de onda.`);
      throw e;
    }
  }
  const start = change(found, before, o.words ?? '');
  let s: Settings | undefined;
  if (o.save || (!o.talk && !process.stdin.isTTY)) {
    s = propose(found, start);
    settingsLines(s, found).forEach((l) => say(l));
    if (!o.save) {
      say(`\nHenüz kaydedilmedi. Kaydetmek için aynı komuta --save ekle; değişiklikleri tırnak içinde yaz. ${HELP}`);
      return 0;
    }
  } else {
    const talk = o.talk ?? terminal();
    try {
      s = await screen(found, start, talk);
    } finally {
      if ('close' in talk) (talk as { close: () => void }).close();
    }
    if (!s) {
      say('\nVazgeçildi; hiçbir şey kaydedilmedi.');
      return 1;
    }
  }

  const kept = writeSettings(s);
  say(`\nKaydedildi: ${settingsPath()}${kept ? `\nÖnceki ayar duruyor: ${kept}` : ''}`);
  const dir = skillDir(s.chat);
  if (dir) {
    const r = installSkill(dir);
    say(`Sohbet komutu: ${r.file}${r.kept ? ` (eskisi: ${path.basename(r.kept)})` : ''}`);
  }
  const r = await (o.sync ?? (() => syncSkills(SKILL_CACHE, loadRegistry())))();
  say(`Yöntem notları: ${r.synced.length} indirildi, ${r.skipped.length} zaten vardı${r.failed.length ? `, ${r.failed.length} indirilemedi (Proofmill onsuz da çalışır)` : ''}`);
  say(dir ? `Hazır. ${s.chat === 'claude' ? 'Claude Code' : 'Codex'} sohbetine "proofmill: bir fikrim var" yaz.` : 'Hazır. Komutlar: node src/cli.ts');
  return 0;
}
