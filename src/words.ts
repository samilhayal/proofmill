// Everything a person reads or types is English. The first names were Turkish: they are what older
// projects and settings hold on disk, so they stay as ids inside, and still work when typed.

const COMMANDS: Record<string, string> = { ekip: 'team', devam: 'continue', kurallar: 'rules', teslim: 'deliver', modeller: 'models', uret: 'make', kontrol: 'check', gece: 'night', trends: 'trend', tam: 'ready', yonler: 'directions', puan: 'score', devral: 'adopt', kalan: 'leftovers', ihtiyac: 'needs', sinir: 'limit' };
const FLAGS: Record<string, string> = { '--ekip': '--team', '--izin': '--permission', '--onayli': '--approved', '--yeniden': '--again', '--kapat': '--close', '--duzelt': '--fix', '--neden': '--why', '--ek': '--feature' };
const VALUES: Record<string, Record<string, string>> = {
  '--by': { chat: 'sohbet', worker: 'isci' },
  '--kind': { idea: 'fikir', design: 'tasarim', bug: 'hata', facts: 'bilgi', image: 'gorsel', text: 'metin' },
  '--genre': { oyun: 'games', saglik: 'health', egitim: 'education', eglence: 'entertainment', finans: 'finance', uretkenlik: 'productivity', sosyal: 'social', yasam: 'lifestyle', fotograf: 'photo', yemek: 'food', seyahat: 'travel', muzik: 'music', alisveris: 'shopping', spor: 'sports', haber: 'news', araclar: 'utilities', kitap: 'books' },
};
const KEYS: Record<string, string> = {
  code: 'kod', review: 'denetim', security: 'guvenlik', second: 'ikinci', idea: 'fikir', research: 'arastirma', facts: 'bilgi', watch: 'bekci',
  screen: 'ekran', image: 'gorsel', text: 'metin', critical: 'kritik', backup: 'yedek', ceiling: 'sinir', ban: 'yasakmodel', usage: 'kota', accounts: 'hesap', blocked: 'yasak',
};
const CHOICES: Record<string, string> = { chat: 'sohbet', suggested: 'oneri', none: 'yok' };
const LEVELS: Record<string, string> = { save: 'koru', plenty: 'bol' };
const STATES: Record<string, string> = {
  done: 'tamamlandi', waiting: 'beklemede', unverified: 'dogrulanmadi', failed: 'basarisiz', 'back to the plan': 'plana-dondu', conflict: 'cakisti',
  'breaks together': 'birlikte-bozuk', 'not started': 'baslamadi', 'branch changed': 'dal-degisti', joined: 'birlesti', computer: 'bilgisayar', reported: 'tespit', proven: 'kanitlandi', fixed: 'duzeltildi', verified: 'dogrulandi',
  branch: 'dal', merge: 'birlestir', push: 'gonder', team: 'ekip', worker: 'isci', design: 'tasarim', bug: 'hata',
};

const own = (t: Record<string, string>, k: string): string => (Object.hasOwn(t, k) ? t[k] : k);
const ENGLISH = Object.fromEntries([STATES, LEVELS, CHOICES, KEYS].flatMap((t) => Object.entries(t).map(([en, id]) => [id, en])));

/** The English word for a stored id; anything else as it is. */
export const shown = (id: string): string => own(ENGLISH, id);

/** Only an option and the value right after it are renamed: a request text is never touched. */
export function commandWords(argv: string[]): string[] {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) return [];
  return [own(COMMANDS, cmd), ...rest.map((a, i) => own(VALUES[rest[i - 1]] ?? {}, own(FLAGS, a)))];
}

export const setupKey = (key: string): string => own(KEYS, key);
export const setupChoice = (value: string): string => own(CHOICES, value);
export const usageLevel = (level: string): string => own(LEVELS, level);
