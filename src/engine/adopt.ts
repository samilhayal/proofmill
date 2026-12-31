// `proofmill devral`: an app that already exists comes under the same checks as a new one. Nothing in
// it is changed and no model is called: the engine says what it can check today, what is missing, and
// where a change would be risky. With `save` it writes the two papers every later step reads.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadGates, runGate } from '../gates/gates.ts';
import { PLAY_FILE } from '../play/play.ts';
import { TEST_FILE } from '../review/scans.ts';
import { highRiskFiles } from './task-types.ts';

export interface Adoption { ready: boolean; lines: string[]; written: string[] }

const AGREEMENT = `# Var olan uygulama: anlaşma

## Ne ve kimin için

## Korunacaklar (dokunulmayacak davranış, ekran, veri)

## Bu turda yapılacaklar

## Kullanıcının vereceği kararlar (para, hesap, yayın)

## Bitince (dal: bu bilgisayarda kendi dalında · github: GitHub'da kendi dalında · birlestir: ana dala · gonder: ana dala ve GitHub'a)
Teslim: github

## Denenemeyecek olanlar
`;
const DESIGN = `# Tasarım kuralları

Seçilen yön: mevcut tasarım

Yeni ekranlar var olanlara benzer: aynı renkler, yazı tipi, boşluk ve bileşenler.
`;

export function adopt(repo: string, o: { save?: boolean; runTests?: boolean } = {}): Adoption {
  const git = (args: string[]) => spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const lines: string[] = [];
  const written: string[] = [];
  let ready = true;
  const say = (good: boolean, text: string, must = true) => {
    lines.push(`${good ? '✓' : must ? '✗' : '!'} ${text}`);
    if (!good && must) ready = false;
  };
  if (git(['rev-parse', '--verify', 'HEAD']).status !== 0) return { ready: false, written, lines: ['✗ git deposu değil ya da hiç commit yok; önce bugünkü hâlini commit et'] };
  const files = git(['ls-files']).stdout.split('\n').filter(Boolean);
  const dirty = !!git(['status', '--porcelain']).stdout.trim();
  say(!dirty, dirty ? 'commit edilmemiş değişiklik var; işçiler onu görmez' : 'bütün değişiklikler kayıtlı');
  const code = files.filter((f) => /\.(ts|tsx|js|jsx|mjs|py|sql|swift|kt|dart|go|rs|vue|svelte)$/.test(f));
  const tests = files.filter((f) => TEST_FILE.test(f));
  lines.push(`  ${code.length} kod dosyası, ${tests.length} deneme dosyası`);

  const gates = loadGates(repo);
  const saved = existsSync(path.join(repo, 'proofmill.gates.json'));
  const hasTest = gates.some((g) => g.kind === 'test');
  say(hasTest, hasTest ? `deneme komutu var: ${gates.map((g) => g.name).join(', ')}` : 'deneme komutu yok: önce bugünkü davranışı tutan birkaç deneme yaz (en önemli kullanıcı yolu), sonra yeni iş');
  if (hasTest) say(saved, saved ? 'kontroller onaylı' : 'kontroller onaylanmadı: gates --repo D --check, sonra --save');
  if (hasTest && o.runTests !== false) for (const g of gates.filter((x) => x.kind !== 'play')) {
    const r = runGate(repo, g);
    // What is red today stays known as red: a task is only judged by what it makes worse.
    say(r.ok, r.ok ? `${g.name} bugün geçiyor` : `${g.name} bugün geçmiyor (${(r.reason ?? '').split('\n')[0]}); eski hata yeni işe sayılmaz ama önce bunu düzeltmek işi kolaylaştırır`, false);
  }
  const robot = existsSync(path.join(repo, PLAY_FILE));
  say(robot, robot ? 'robot ekranları deniyor' : `robot yok (${PLAY_FILE}): ekran işi denenemez. Uygulamanın başlatma komutunu ve bugünkü ana yolu yaz`, false);
  const risky = highRiskFiles(files);
  if (risky.length) lines.push(`  dikkat isteyen yerler (${risky.length}), değişirse yüksek risk sayılır: ${[...new Set(risky.map((f) => path.posix.dirname(f)))].slice(0, 6).join(', ')}`);

  for (const [name, text] of [['anlasma.md', AGREEMENT], ['tasarim.md', DESIGN]] as const) {
    const file = path.join(repo, 'docs', 'proofmill', name);
    if (existsSync(file)) { lines.push(`✓ ${name} var`); continue; }
    if (!o.save) { say(false, `docs/proofmill/${name} yok; --save yazar`); continue; }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text, { flag: 'wx' });
    written.push(`docs/proofmill/${name}`);
  }
  return { ready, lines, written };
}
