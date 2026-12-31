// English names for the commands, options and setup choices that were first named in Turkish. Both
// work; everything behind this file knows only the first name.

const COMMANDS: Record<string, string> = { team: 'ekip', continue: 'devam', rules: 'kurallar', teslim: 'deliver', models: 'modeller', make: 'uret', check: 'kontrol', night: 'gece', trends: 'trend', ready: 'tam', directions: 'yonler', score: 'puan', adopt: 'devral', leftovers: 'kalan', needs: 'ihtiyac', sinir: 'limit' };
const FLAGS: Record<string, string> = { '--team': '--ekip', '--permission': '--izin', '--onayli': '--approved', '--again': '--yeniden', '--close': '--kapat', '--fix': '--duzelt', '--why': '--neden', '--feature': '--ek' };
const VALUES: Record<string, Record<string, string>> = {
  '--by': { chat: 'sohbet', worker: 'isci' },
  '--kind': { idea: 'fikir', design: 'tasarim', bug: 'hata', facts: 'bilgi', image: 'gorsel', text: 'metin' },
};
const KEYS: Record<string, string> = {
  code: 'kod', review: 'denetim', security: 'guvenlik', second: 'ikinci', idea: 'fikir', research: 'arastirma', facts: 'bilgi', watch: 'bekci',
  screen: 'ekran', image: 'gorsel', text: 'metin', critical: 'kritik', backup: 'yedek', ceiling: 'sinir', ban: 'yasakmodel', usage: 'kota', accounts: 'hesap', blocked: 'yasak',
};
const CHOICES: Record<string, string> = { chat: 'sohbet', suggested: 'oneri', none: 'yok' };
const LEVELS: Record<string, string> = { save: 'koru', plenty: 'bol' };

const own = (t: Record<string, string>, k: string): string => (Object.hasOwn(t, k) ? t[k] : k);

/** Only an option and the value right after it are renamed: a request text is never touched. */
export function firstNames(argv: string[]): string[] {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) return [];
  return [own(COMMANDS, cmd), ...rest.map((a, i) => own(VALUES[rest[i - 1]] ?? {}, own(FLAGS, a)))];
}

export const setupKey = (key: string): string => own(KEYS, key);
export const setupChoice = (value: string): string => own(CHOICES, value);
export const usageLevel = (level: string): string => own(LEVELS, level);
