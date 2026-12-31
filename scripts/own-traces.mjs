// node scripts/own-traces.mjs: looks for its user's own traces before this repository is shared: name,
// e-mail, home folder, blocked projects and extra accounts, in every file and in the git history.
// The words come from this machine, so none of them is written here.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const git = (...a) => spawnSync('git', a, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 }).stdout ?? '';
// The licence line and the project's own public address name their owner on purpose.
const open = (s) => s.replace(/^\+?Copyright \(c\) \d{4} [\w-]+\r?$/gm, '').replace(/github(?:\.com\/|:)[\w-]+\/proofmill(?![\w-])/g, '');
const plain = (s) => open(s).toLocaleLowerCase('tr').normalize('NFD').replace(/\p{M}/gu, '').replaceAll('ı', 'i');

const name = git('config', 'user.name').trim();
const mail = git('config', 'user.email').trim();
const words = new Set([name, mail, mail.split('@')[0], mail.split(/[@._+-]/)[0], path.basename(os.homedir())]);
const settings = process.env.PROOFMILL_SETTINGS ?? path.join(os.homedir(), '.proofmill', 'settings.json');
if (existsSync(settings)) {
  const s = JSON.parse(readFileSync(settings, 'utf8'));
  for (const p of s.blockedProjects) words.add(p);
  for (const a of s.accounts) if (a.id !== a.cli) words.add(a.id);
}
const look = [...words].map(plain).filter((w) => w.length >= 4);

let found = 0;
const report = (where, text) => {
  for (const [i, line] of text.split('\n').entries()) {
    const hit = look.find((w) => plain(line).includes(w));
    if (hit) { found++; console.log(`${where}:${i + 1} "${hit}"`); }
  }
};
for (const f of git('ls-files', '-co', '-z', '--exclude-standard').split('\0')) {
  if (!f || !existsSync(f) || !statSync(f).isFile()) continue;
  report('file name', f);
  report(f, readFileSync(f, 'utf8'));
}
const inFiles = found;
const past = plain(git('log', '--all', '-p', '--format=%an %ae %cn %ce %B'));
const inHistory = look.filter((w) => past.includes(w));
console.log(`in the files: ${inFiles || 'none'}\nin the git history: ${inHistory.length ? `${inHistory.length} words` : 'none'}`);
process.exitCode = inFiles || inHistory.length ? 1 : 0;
