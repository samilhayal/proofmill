// From what was found and what the owner said to a full policy, and back to a table a person can
// read. Pure: the same input always gives the same settings.

import { setupChoice, setupKey, usageLevel } from '../words.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Family } from '../agents/types.ts';
import { LEVEL_CAP, type DailyCap } from '../router/budget.ts';
import { checkPolicy, PolicyError, resolveRole, usageWeight, type Policy, type Resolved, type Role, type Rung } from '../router/policy.ts';
import { Store } from '../store/db.ts';
import { isEffort, levelOf, readCeiling, refusal } from '../router/limits.ts';
import { FAMILY_OF, type Found } from './detect.ts';
import { SettingsError, writerFor, type Answers, type Settings, type Usage } from './settings.ts';

const MODELS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'models.json');

type Tier = 'light' | 'everyday' | 'strong';
export interface ModelTable {
  families: Record<Family, Record<Tier, string[]>>;
  roles: Record<string, { wish: string[]; solo: string[]; share?: boolean; why: string }>;
}
export const loadModels = (): ModelTable => JSON.parse(readFileSync(MODELS, 'utf8')) as ModelTable;

/** The jobs a person hands out; each covers one or more policy roles. */
export const JOBS: { id: string; label: string; roles: (role: string) => boolean }[] = [
  { id: 'kod', label: 'Kod yazma', roles: (r) => r.startsWith('produce_') },
  { id: 'kritik', label: 'Kritik iş (yüksek riskli kod)', roles: (r) => r === 'produce_high' || r === 'review_security' },
  { id: 'test', label: 'Testler ve robot senaryoları', roles: (r) => r === 'acceptance_tests' },
  { id: 'denetim', label: 'Kod denetimi', roles: (r) => r.startsWith('review_of_') || r === 'factory_self_review' },
  { id: 'guvenlik', label: 'Güvenlik denetimi (riskli işte)', roles: (r) => r === 'review_security' },
  { id: 'ikinci', label: 'İkinci göz (plan, test, denetim)', roles: (r) => r === 'second_eye' },
  { id: 'fikir', label: 'Fikir tartışması', roles: (r) => r.startsWith('idea_') },
  { id: 'arastirma', label: 'Fikir, tasarım ve plan araştırması', roles: (r) => r === 'research' || r === 'research_second' },
  { id: 'bilgi', label: 'Basit bilgi arama (sürüm, fiyat, liste)', roles: (r) => r === 'research_quick' },
  { id: 'bekci', label: 'Gece nöbeti (durum kontrolü)', roles: (r) => r === 'watch' },
  { id: 'plan', label: 'Plan denetimi', roles: (r) => r === 'plan_check' },
  { id: 'ekran', label: 'Ekran görüntüsü değerlendirme', roles: (r) => r === 'look' },
  { id: 'metin', label: 'Uygulamanın yazıları', roles: (r) => r === 'text' },
  { id: 'gorsel', label: 'Resim çizme', roles: (r) => r === 'image' },
];

export const FAMILY_NAME: Record<Family, string> = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini' };
const FAMILIES = Object.keys(FAMILY_NAME) as Family[];
/** A model named by hand is asked about by name; the effort it gets is set within the ceiling later. */
const EFFORT_FREE = 'low';
/** Jobs the chat may keep for itself, and the one that may stay undone. */
const BY_CHAT = ['kod', 'kritik', 'metin', 'gorsel'];
const nobody = (job: string, v: string) => (v === 'sohbet' && BY_CHAT.includes(job)) || (v === 'yok' && job === 'gorsel');
const LEVELS = ['koru', 'normal', 'bol'];
/** Workers or voices at the same time: more only wait for each other and for the checks. */
const MAX_AT_ONCE = 5;

/** What to suggest when nobody said otherwise. Codex reports its real limits, so it needs no cap of ours. */
export const SUGGESTED_USAGE: Record<Family, Usage> = { claude: 'normal', gpt: 'bol', gemini: 'normal' };

function chooseModel(patterns: string[], models: string[]): string | undefined {
  for (const p of patterns) {
    const hit = models.find((m) => new RegExp(p).test(m));
    if (hit) return hit;
  }
  return models[0];
}

interface Pick {
  family: Family;
  model?: string;
  count: number;
}

/** "claude:opus*3+gpt" → who does the job, checked against what this machine has. */
function readPicks(job: string, value: string, have: Map<Family, string[]>, table: ModelTable, refused: (model: string) => string | undefined = () => undefined, allowed?: string): Pick[] {
  const def = JOBS.find((j) => j.id === job);
  if (!def) throw new SettingsError(`"${job}" diye bir iş yok; işler: ${JOBS.map((j) => j.id).join(', ')}`);
  const picks = value.split('+').map((one): Pick => {
    const m = /^([a-z]+)(?::([\w.-]+))?(?:\*(\d))?$/.exec(one.trim());
    if (!m) throw new SettingsError(`${job}: "${one}" anlaşılmadı; biçim: aile, aile:model ya da aile:model*3`);
    const [, family, model, n] = m as unknown as [string, Family, string | undefined, string | undefined];
    if (!have.has(family)) throw new SettingsError(`${job}: "${family}" kullanılan hesaplar arasında yok (${[...have.keys()].join(', ')})`);
    if (job !== 'fikir' && !Object.keys(table.roles).some((r) => def.roles(r) && table.roles[r].wish.some((w) => w.startsWith(`${family}.`)))) throw new SettingsError(`${FAMILY_NAME[family]} bu işi yapamaz: ${def.label}`);
    if (model && `${family}:${model}` === allowed) return { family, model, count: Number(n ?? 1) };
    const no = model && refused(model);
    if (no) throw new SettingsError(`${job}: ${model} kullanılamaz, ${no}`);
    if (model && !have.get(family)!.includes(model)) throw new SettingsError(`${job}: "${model}" bu hesapta yok; olanlar: ${have.get(family)!.join(', ')}`);
    return { family, model, count: Number(n ?? 1) };
  });
  const total = picks.reduce((s, p) => s + p.count, 0);
  if (total < 1 || total > MAX_AT_ONCE || picks.some((p) => p.count < 1)) throw new SettingsError(`${job}: aynı anda 1-${MAX_AT_ONCE} ajan olabilir`);
  if (job !== 'fikir' && picks.length > 1) throw new SettingsError(`${job}: tek model seç; birkaç model yalnız fikir işinde`);
  if (job !== 'fikir' && job !== 'kod' && total > 1) throw new SettingsError(`${job}: *${total} yalnız kod ve fikir işinde olur`);
  return picks;
}

export function propose(found: Found[], a: Answers = {}, table: ModelTable = loadModels()): Settings {
  const ready = found.filter((f) => f.signedIn && f.models.length);
  for (const id of a.use ?? []) if (!ready.some((f) => f.id === id)) throw new SettingsError(`"${id}" kullanılamıyor: ${found.some((f) => f.id === id) ? 'giriş yapılmamış' : 'bu bilgisayarda yok'}`);
  const accounts = ready.filter((f) => (a.use ? a.use.includes(f.id) : !f.extra));
  if (!accounts.length) throw new SettingsError('kullanılabilecek hesap yok');
  const limits = { ban: a.ban, ceiling: a.ceiling };
  // Medium is where work starts, unless the owner's ceiling is lower.
  const effort = a.ceiling && readCeiling(a.ceiling).effort === 'low' ? 'low' : 'medium';
  const refused = (family: Family, model: string) => refusal(limits, { model, ...(family === 'gemini' ? {} : { effort }) });
  const have = new Map<Family, string[]>();
  // A model the owner allowed for one job; it has to be on every account of its family.
  const allow = Object.fromEntries(Object.entries(a.allow ?? {}).filter(([job, v]) => a.set?.[job]?.replace(/\*\d$/, '') === v && accounts.some((x) => v.startsWith(`${x.family}:`)) && accounts.every((x) => !v.startsWith(`${x.family}:`) || x.models.includes(v.slice(x.family.length + 1)))));
  for (const family of FAMILIES) {
    const lists = accounts.filter((x) => x.family === family).map((x) => x.models);
    // Two accounts of one family share the work, so only models both have count.
    if (!lists.length) continue;
    const common = lists[0].filter((m) => lists.every((l) => l.includes(m)));
    if (!common.length) throw new SettingsError(`${FAMILY_NAME[family]} hesaplarının ortak modeli yok; birini çıkar: hesap=-${accounts.findLast((x) => x.family === family)!.id}`);
    const free = common.filter((m) => !refused(family, m));
    if (!free.length) throw new SettingsError(`${FAMILY_NAME[family]}: bütün modelleri yasak ya da üst sınırın üstünde; sınırı değiştir ya da hesabı çıkar: hesap=-${accounts.findLast((x) => x.family === family)!.id}`);
    have.set(family, free);
  }
  for (const [f, u] of Object.entries(a.usage ?? {})) {
    if (!FAMILIES.includes(f as Family)) throw new SettingsError(`"${f}" yok; aileler: ${FAMILIES.join(', ')}`);
    if (!(typeof u === 'number' ? u > 0 && u <= 100 : LEVELS.includes(u as string))) throw new SettingsError(`${f}: kullanım koru, normal, bol ya da 1-100 arası bir sayı olmalı`);
  }
  const usage = Object.fromEntries([...have.keys()].map((f) => [f, a.usage?.[f] ?? SUGGESTED_USAGE[f]])) as Partial<Record<Family, Usage>>;
  const byChat = !a.set?.kod || a.set.kod === 'sohbet';
  const set = new Map(Object.entries(a.set ?? {}).filter(([job, v]) => !nobody(job, v)).map(([job, v]) => [job, readPicks(job, v, have, table, (m) => refusal(limits, { model: m, effort: EFFORT_FREE }), allow[job])]));
  const oneFamily = have.size === 1;
  const chat = [...have.keys()][0];

  const pools: Policy['pools'] = {};
  const agentOf = (family: Family): string => {
    const ids = accounts.filter((x) => x.family === family).map((x) => x.id);
    if (ids.length === 1) return ids[0];
    pools[family] = { accounts: ids, cooldownHours: 5 };
    return `pool:${family}`;
  };
  const rung = (family: Family, tier: Tier, own?: string): Rung | undefined => {
    const model = have.has(family) ? chooseModel(table.families[family][tier], have.get(family)!) : undefined;
    // Gemini's effort is part of the model's name.
    return model ? { agent: agentOf(family), model, ...(family === 'gemini' ? {} : { effort: own ?? effort }) } : undefined;
  };
  // A backup that is no longer on this machine is passed over; it was checked when it was named.
  const backups = (a.backup ?? []).map((b) => b.split(':') as [Family, string?]).map(([family, model]) => ({ family, model })).filter((b) => have.has(b.family) && (!b.model || have.get(b.family)!.includes(b.model)));
  const roles: Record<string, Role> = {};
  const add = (name: string, r: ModelTable['roles'][string]) => {
    // One membership: its own models do every job it can do, each in a fresh session.
    const can = name === `review_of_${chat}` || r.wish.some((w) => w.startsWith(`${chat}.`));
    const wishes = (oneFamily ? (can ? r.solo.map((t) => `${chat}.${t}`) : []) : r.wish).map((w) => w.split('.') as [Family, Tier, string?]);
    // The narrower job decides: critical work before all code, its security look before critical work.
    const named = ['guvenlik', 'kritik', ...set.keys()].find((job) => set.has(job) && JOBS.find((j) => j.id === job)!.roles(name));
    const picked = named ? set.get(named)![0] : undefined;
    // koru: the family goes last, or its strong model does when there is no other family.
    const place = ([f, tier]: [Family, Tier, string?]) => (picked?.family === f ? 0 : usage[f] === 'koru' ? (oneFamily && tier === 'everyday' ? 1 : 2) : 1);
    const use: Rung[] = [];
    const ladder = wishes.sort((x, y) => place(x) - place(y)).map(([family, tier, own]) => rung(family, tier, own));
    // A model named by hand goes first; the others stay behind it for when its limit is reached.
    if (picked?.model && ladder[0]) ladder.unshift(...ladder.filter((x) => x?.agent === ladder[0]!.agent && x.model === ladder[0]!.model && x.effort !== 'high').map((x) => ({ ...x!, model: picked.model!, ...(allow[named!] ? { allowed: true as const } : {}) })));
    const first = ladder.find((x) => x);
    const spare = backups.flatMap((b): Rung[] => {
      const mine = ladder.filter((x): x is Rung => !!x && x.agent === agentOf(b.family) && (!b.model || x.model === b.model));
      if (mine.length || !b.model || !r.wish.some((w) => w.startsWith(`${b.family}.`))) return mine;
      return [{ agent: agentOf(b.family), model: b.model, ...(b.family === 'gemini' ? {} : { effort }) }];
    });
    for (const one of [first, ...spare, ...ladder]) {
      if (one && !refusal(limits, one) && !use.some((u) => u.agent === one.agent && u.model === one.model && u.effort === one.effort)) use.push(one);
    }
    if (use.length) roles[name] = { use, why: r.why, ...(r.share && !picked && !oneFamily && use.length > 1 ? { share: true } : {}) };
  };
  for (const [name, r] of Object.entries(table.roles)) {
    if (name === 'text' ? set.has('metin') : name !== 'image' || !nobody('gorsel', a.set?.gorsel ?? '')) add(name, r);
  }

  // Voices for the idea. The chat brings its own as well; one membership argues with itself in three
  // sessions that look from different places.
  const voices: Pick[] = set.get('fikir') ?? (oneFamily ? [{ family: chat, count: 3 }] : [...have.keys()].filter((f) => f !== chat).map((family) => ({ family, count: 1 })));
  for (const family of FAMILIES) {
    const mine = voices.filter((v) => v.family === family).flatMap((v) => Array.from({ length: v.count }, () => v));
    mine.forEach((v, i) => {
      const one = rung(family, oneFamily && usage[family] !== 'koru' ? 'strong' : 'everyday')!;
      roles[`idea_${family}${mine.length > 1 ? `-${i + 1}` : ''}`] = { use: [{ ...one, model: v.model ?? one.model }], why: 'develops the idea without seeing the others' };
    });
  }

  const caps: Record<string, DailyCap> = {};
  for (const x of accounts) {
    const cap = LEVEL_CAP[typeof usage[x.family] === 'number' ? 'normal' : (usage[x.family] as 'koru' | 'normal' | 'bol')];
    if (cap) caps[x.id] = cap;
  }
  return {
    version: 1, savedAt: new Date().toISOString(),
    answers: { use: accounts.map((x) => x.id), usage: a.usage ?? {}, set: a.set ?? {}, block: a.block ?? [], ...(a.ban?.length ? { ban: a.ban } : {}), ...(a.ceiling ? { ceiling: a.ceiling } : {}), ...(a.backup?.length ? { backup: a.backup } : {}), ...(Object.keys(allow).length ? { allow } : {}) },
    chat, writer: byChat ? 'sohbet' : 'isci', // One writer at a time keeps the app of one piece; more only when the owner asks for it.
    parallel: set.get('kod')?.[0].count ?? 1,
    accounts: accounts.map(({ id, cli, home }) => ({ id, cli, ...(home ? { home } : {}) })),
    usage, caps, blockedProjects: a.block ?? [],
    policy: checkPolicy({ approved: true, ...(oneFamily ? { oneFamily } : {}), pools, roles }),
  };
}

export const HELP = 'örnekler: kod=claude:opus*3 · test=gemini · fikir=claude:opus*2+gpt · kritik=claude:opus · gorsel=gpt · metin=claude · yedek=gemini,claude · sinir=sonnet:medium · yasakmodel=opus · kota=claude:koru · hesap=+codex-ek · yasak=Proje1, Proje2';

/** One line of changes, as typed on the setup screen or passed to `setup`. */
export function change(found: Found[], a: Answers, line: string): Answers {
  const out: Answers = { ...a, usage: { ...a.usage }, set: { ...a.set }, block: [...(a.block ?? [])] };
  const models = [...new Set(found.flatMap((f) => f.models))];
  let rest = line.trim();
  while (rest) {
    // Project names may hold spaces, so that list takes the rest of the line.
    const names = /^(?:yasak|blocked)=(.*)$/su.exec(rest);
    const m = names ? ['', 'yasak', names[1], ''] : /^([a-z]+)=(\S+)\s*(.*)$/su.exec(rest);
    if (!m) throw new SettingsError(`"${rest}" anlaşılmadı; ${HELP}`);
    const key = setupKey(m[1]);
    const value = key === 'yasak' ? m[2] : setupChoice(m[2]);
    rest = m[3];
    if (key === 'yasak') {
      // Names are only added: a blocked project never drops out by itself.
      const names = value.split(',').map((x) => x.trim()).filter(Boolean);
      out.block = [...new Set([...out.block!, ...names])];
    } else if (key === 'hesap') {
      let use = out.use ?? found.filter((f) => f.signedIn && !f.extra).map((f) => f.id);
      for (const one of value.split(',')) use = one.startsWith('-') ? use.filter((id) => id !== one.slice(1)) : [...new Set([...use, one.replace(/^\+/, '')])];
      out.use = use;
    } else if (key === 'yasakmodel') {
      let ban = out.ban ?? [];
      for (const one of value.split(',').filter(Boolean)) {
        if (one.startsWith('-')) { ban = ban.filter((w) => w !== one.slice(1)); continue; }
        if (!models.some((x) => x.toLowerCase().includes(one.toLowerCase()))) throw new SettingsError(`yasakmodel: adında "${one}" geçen model yok; olanlar: ${models.join(', ')}`);
        ban = [...new Set([...ban, one])];
      }
      out.ban = ban;
    } else if (key === 'sinir') {
      if (value === 'yok' || value === 'oneri') { delete out.ceiling; continue; }
      const [word, effort, more] = value.split(':');
      const hits = models.filter((x) => x === word).concat(models.filter((x) => x !== word && x.toLowerCase().includes(word.toLowerCase())));
      if (!word || !hits.length || more !== undefined) throw new SettingsError(`sinir: "${value}" anlaşılmadı; biçim: model ya da model:efor. Modeller: ${models.join(', ')}`);
      if (hits[0] !== word && new Set(hits.map(levelOf)).size > 1) throw new SettingsError(`sinir: "${word}" birden çok modele uyuyor; birini tam yaz: ${hits.join(', ')}`);
      if (effort !== undefined && !isEffort(effort)) throw new SettingsError('sinir: efor low, medium, high ya da xhigh olmalı');
      out.ceiling = `${hits[0]}${effort ? `:${effort}` : ''}`;
    } else if (key === 'yedek') {
      if (value === 'oneri') { delete out.backup; continue; }
      out.backup = value.split(',').map((one) => {
        const [family, model] = one.split(':');
        const mine = found.filter((f) => f.signedIn && f.family === family);
        if (!mine.length) throw new SettingsError(`yedek: "${family}" yok; aileler: ${[...new Set(found.filter((f) => f.signedIn).map((f) => f.family))].join(', ')}`);
        if (model && !mine.some((f) => f.models.includes(model))) throw new SettingsError(`yedek: "${model}" bu hesapta yok; olanlar: ${mine[0].models.join(', ')}`);
        const no = model && refusal({ ban: out.ban, ceiling: out.ceiling }, { model, effort: EFFORT_FREE });
        if (no) throw new SettingsError(`yedek: ${model} kullanılamaz, ${no}`);
        return one;
      });
    } else if (key === 'kota') {
      for (const one of value.split(',')) {
        const [family, word = ''] = one.split(':');
        const level = usageLevel(word);
        out.usage![family as Family] = /^%?\d+$/.test(level) ? Number(level.replace('%', '')) : (level as Usage);
      }
    } else if (value === 'oneri') delete out.set![key];
    else out.set![key] = value;
  }
  return out;
}

export interface JobRow {
  id: string;
  label: string;
  who: string;
  backup?: string;
  warn?: string;
}

/**
 * Who really does each job. Asked from the same resolver a run uses, so the table cannot promise
 * more. `noCommands`: accounts that cannot run commands, so they cannot be the worker.
 */
export function jobTable(s: Settings, noCommands: string[] = []): JobRow[] {
  const store = new Store(':memory:');
  const familyOf = (id: string) => FAMILY_OF[s.accounts.find((x) => x.id === id)!.cli];
  const none = { agentUsageSince: () => ({ calls: 0, tokens: 0 }), rateLimitedSince: () => false };
  const pick = (role: string, avoidFamily?: string | string[], not?: Resolved, notModel?: string): Resolved | undefined => {
    try {
      return resolveRole(s.policy, store, role, { avoidFamily, notModel, familyOf, usage: none, broken: (id, model) => (!!not && not.model === model && familyOf(id) === familyOf(not.agentId)) || (role.startsWith('produce_') && noCommands.includes(id)) });
    } catch (e) {
      if (e instanceof PolicyError) return undefined;
      throw e;
    }
  };
  const name = (r: Resolved) => `${FAMILY_NAME[familyOf(r.agentId)]} · ${r.model}${r.effort ? ` · ${r.effort}` : ''}`;
  const chat = `${FAMILY_NAME[s.chat]} · bu sohbet`;
  try {
    const worker = pick('produce_medium');
    if (s.writer === 'isci' && !worker) throw new SettingsError('kod yazabilecek işçi yok: seçilen hesapların hiçbiri komut çalıştıramıyor');
    const writer: Family = s.writer === 'sohbet' ? s.chat : familyOf(worker!.agentId);
    return JOBS.map(({ id, label }): JobRow => {
      const spare = worker && pick('produce_medium', undefined, worker);
      const team = worker ? `${s.parallel > 1 ? `aynı anda ${s.parallel} işçi` : 'sırayla'}: ${name(worker)}${spare ? `; sınır dolarsa ${name(spare)}` : ''}` : undefined;
      if (id === 'kod') return s.writer === 'sohbet' ? { id, label, who: chat, ...(team ? { backup: `parçalı işte ${team}` } : {}) } : { id, label, who: name(worker!), backup: `parçalı işte ${team}` };
      if (id === 'kritik') {
        const by = writerFor(s, 'high');
        const high = by === 'isci' ? pick('produce_high') : undefined;
        if (by === 'isci' && !high) return { id, label, who: 'kimse', warn: 'bu işi yapabilecek model yok; bu adım çalışmaz' };
        const after = high && pick('produce_high', undefined, high);
        return { id, label, who: high ? name(high) : chat, ...(after ? { backup: `yedek: ${name(after)}` } : {}) };
      }
      if (id === 'metin' || id === 'gorsel') {
        const maker = pick(id === 'metin' ? 'text' : 'image');
        if (maker) return { id, label, who: `${name(maker)}${id === 'gorsel' ? ' · hesabın kendi resim aracı' : ''}` };
        const v = s.answers.set?.[id];
        return { id, label, who: id === 'metin' || v === 'sohbet' ? `${chat}${id === 'gorsel' ? ', kendi aracıyla' : ''}` : v === 'yok' ? 'kapalı' : 'çizebilen hesap yok' };
      }
      if (id === 'fikir') {
        const voices = new Map<string, number>();
        for (const r of Object.keys(s.policy.roles).filter((x) => x.startsWith('idea_'))) voices.set(name(pick(r)!), (voices.get(name(pick(r)!)) ?? 0) + 1);
        return { id, label, who: [chat, ...[...voices].map(([who, n]) => (n > 1 ? `${n} × ${who}` : who))].join(' + ') };
      }
      const judge = pick(`review_of_${writer}`, writer);
      // As in a run (secondEye): a third family if there is one, else another model of the judge's family.
      const eye = (role: string) => judge && (pick(role, [writer, familyOf(judge.agentId)], undefined, judge.model) ?? pick(role, writer, undefined, judge.model));
      if (id === 'ikinci') {
        const second = eye('second_eye');
        const chosen = s.answers.set?.ikinci?.split(':')[0] as Family | undefined;
        return second ? { id, label, who: name(second), ...(chosen && chosen !== familyOf(second.agentId) ? { warn: `${FAMILY_NAME[chosen]} seçildi ama işi yazan ya da ilk denetleyen o` } : {}) } : { id, label, who: 'yok', warn: 'başka model yok: plana, testlere ve koda tek model bakar' };
      }
      const [role, avoid] = id === 'test' ? ['acceptance_tests', writer] : id === 'denetim' ? [`review_of_${writer}`, writer]
        : id === 'guvenlik' ? ['review_security', writer] : id === 'arastirma' ? ['research'] : id === 'bilgi' ? ['research_quick'] : id === 'bekci' ? ['watch'] : id === 'plan' ? ['plan_check', s.chat] : ['look', writer];
      const first = (id === 'guvenlik' ? eye(role) : undefined) ?? pick(role, avoid);
      if (!first) return { id, label, who: 'kimse', warn: 'bu işi yapabilecek model yok; bu adım çalışmaz' };
      const next = pick(role, avoid, first);
      const also = id === 'arastirma' ? pick('research_second', familyOf(first.agentId), undefined, first.model) : undefined;
      const wanted = s.answers.set?.[id]?.split(':')[0] as Family | undefined;
      return {
        id, label, who: `${name(first)}${also ? ` + ${name(also)}` : ''}`, ...(next ? { backup: `yedek: ${name(next)}` } : {}),
        ...(wanted && wanted !== familyOf(first.agentId) ? { warn: `${FAMILY_NAME[wanted]} seçildi ama ${id === 'plan' ? 'planı' : 'kodu'} o yazıyor; başka aile varken kimse kendini denetlemez` } : {}),
      };
    });
  } finally {
    store.close();
  }
}

/** Target share of each family where several could do a job equally well. */
export function shares(usage: Settings['usage']): { family: Family; usage: Usage; percent: number }[] {
  const rows = (Object.entries(usage) as [Family, Usage][]).map(([family, u]) => ({ family, usage: u, weight: usageWeight(u) }));
  const total = rows.reduce((n, r) => n + r.weight, 0);
  return rows.map(({ family, usage: u, weight }) => ({ family, usage: u, percent: Math.round((weight / total) * 100) }));
}
