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
import { shown } from '../words.ts';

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
  if (f.works!.ok) return 'can run commands and write files';
  const n = f.works!.needsAdmin;
  if (n?.holder) return `text work only (writing tests, review); ${n.holder} holds the permission for commands, and on Windows only one Codex account can have it at a time`;
  if (n) return 'text work only; to run commands, Windows asks once for administrator permission: node src/cli.ts doctor --permission';
  return `text work only; the command test failed (${f.works!.reason.slice(0, 120)})`;
}

export function foundLines(found: Found[]): string[] {
  const other = unsupported();
  return [
    'Found on this computer (no tokens spent)',
    ...found.map((f) => {
      const say = !f.installed ? `not installed${INSTALL[f.cli] ? `; if you have a membership: ${INSTALL[f.cli]}` : ''}` : !f.signedIn ? `not signed in; to sign in: ${LOGIN[f.cli]}` : [
        'signed in', f.plan && `plan: ${f.plan}`, f.models.length > 4 ? `${f.models.length} models` : f.models.join(', '),
        f.works && commandState(f), f.extra && `extra account, not used by itself: accounts=+${f.id}`,
      ].filter(Boolean).join(' · ');
      return `  ${f.signedIn ? (f.extra ? '?' : '✓') : '✗'} ${f.id.padEnd(14)} ${FAMILY_NAME[f.family].padEnd(7)} ${say}`;
    }),
    ...(other.length ? [`  Installed, but Proofmill cannot use it yet: ${other.join(', ')}`] : []),
  ];
}

const fmt = (n: number) => (n >= 1_000_000 ? `${n / 1_000_000}M` : `${n / 1000}k`);

export function settingsLines(s: Settings, found: Found[] = []): string[] {
  const rows = jobTable(s, found.filter((f) => f.works?.ok === false).map((f) => f.id));
  const width = Math.max(...rows.map((r) => r.label.length));
  const first = (family: Family) => s.accounts.find((a) => (a.cli === 'codex' ? 'gpt' : a.cli === 'agy' ? 'gemini' : 'claude') === family)!.id;
  const several = Object.keys(s.usage).length > 1;
  return [
    'Who does what',
    ...rows.flatMap((r) => [`  ${shown(r.id).padEnd(9)} ${r.label.padEnd(width)}  ${r.who}${r.backup ? `  (${r.backup})` : ''}`, ...(r.warn ? [`  ${' '.repeat(9)} ! ${r.warn}`] : [])]),
    ...(s.policy.oneFamily ? ['  One membership: every job runs in its own session and on its own model. A second membership makes the checks stronger, because another family looks.'] : []),
    '',
    'How much is used',
    ...shares(s.usage).map(({ family, usage, percent }) => {
      const cap = s.caps[first(family)];
      return `  ${FAMILY_NAME[family].padEnd(7)} ${String(typeof usage === 'number' ? `share ${usage}` : shown(usage)).padEnd(7)} ${several ? `aim ${percent}% of equal work · ` : ''}${cap ? `per account at most ${cap.dailyCalls} calls or ${fmt(cap.dailyTokens)} tokens a day` : family === 'gpt' ? 'no daily limit, how full the account really is gets watched' : 'no daily limit'}`;
    }),
    '',
    `Ceiling (nothing above it is used without asking): ${s.answers.ceiling ?? 'none'}`,
    `Models never used: ${s.answers.ban?.join(', ') || 'none'}`,
    `Backup order: ${s.answers.backup?.join(', ') || 'the suggested one'}`,
    `Projects never touched: ${s.blockedProjects.join(', ') || 'none'}`,
  ];
}

/** Earlier choices that no longer fit this machine (an account signed out, a model gone) are let go, and said. */
function stillFits(found: Found[], a: Answers, say: Talk['say']): Answers {
  let out: Answers = { ...a };
  const gone = (a.use ?? []).filter((id) => !found.some((f) => f.id === id && f.signedIn));
  if (gone.length) {
    say(`${gone.join(', ')} from the earlier setup can no longer be used; taken out.`);
    const left = a.use!.filter((id) => !gone.includes(id));
    out = { ...out, use: left.length ? left : undefined };
  }
  for (const [job, v] of Object.entries(a.set ?? {})) {
    try {
      propose(found, { use: out.use, set: { [job]: v } });
    } catch (e) {
      if (!(e instanceof SettingsError)) throw e;
      say(`${shown(job)}=${shown(v)} from the earlier setup no longer holds; taken out.`);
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
    t.say(`\nEnter: set it up like this. Saves the settings, adds the "proofmill" command to your chat, downloads three method notes from GitHub.\n       After this, calls in this table do not ask for permission again.\nTo change something, type it; ${HELP}\nLeave: q`);
    const line = (await t.ask('> '))?.trim();
    if (line === undefined || /^(q|quit)$/i.test(line)) return undefined;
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
 * `proofmill models --repo DIR`: the models of one project, chosen when its development starts.
 * Without words it shows what holds now; with them, what would change; `save` keeps it.
 */
export async function projectModels(repo: string, o: { words?: string; save?: boolean; find?: () => Promise<Found[]>; say?: Talk['say']; /** Only the page sets this, after the owner saw the warning: "job" and the "family:model" over the limits. */ allow?: [string, string] } = {}): Promise<void> {
  const say = o.say ?? ((l: string) => console.log(l));
  const base = readSettings();
  const now = settingsFor(repo);
  let s = now;
  if (o.words || o.save) {
    const found = (await (o.find ?? (() => detect({ tryAccounts: false })))()).filter((f) => base.accounts.some((a) => a.id === f.id));
    if (/(^|\s)(yasak|blocked|hesap|accounts|kota|usage)=/.test(o.words ?? '')) throw new SettingsError(`accounts, usage and blocked projects change only in the setup: ${SETUP}`);
    const start = stillFits(found, { ...now.answers, use: base.accounts.map((a) => a.id), usage: base.answers.usage, block: base.blockedProjects }, say);
    const next = change(found, start, o.words ?? '');
    if (o.allow) next.allow = { ...next.allow, [o.allow[0]]: o.allow[1] };
    const freed = (base.answers.ban ?? []).filter((w) => !next.ban?.includes(w));
    if (freed.length) throw new SettingsError(`${freed.join(', ')} is banned in the setup; only the setup lifts a ban: ${SETUP}`);
    if (looser(next.ceiling, base.answers.ceiling)) throw new SettingsError(`the ceiling in the setup is ${base.answers.ceiling}; a project can only lower it. To raise it: ${SETUP}`);
    s = propose(found, next);
  }
  settingsLines(s).forEach((l) => say(l));
  if (o.save) say(`\nSaved for this project: ${writeProjectModels(repo, s, base)}`);
  else say(o.words ? '\nNot saved yet; add --save to the same command.' : existsSync(projectFile(repo)) ? '\nThis table was chosen for this project.' : '\nNothing was chosen for this project; the table from the setup holds.');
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
    const own = [...(['kod', 'kritik', 'metin', 'gorsel'].includes(r.id) ? [['sohbet', 'This chat']] : []), ...(r.id === 'gorsel' ? [['yok', 'Off']] : []), ...models.filter(([v]) => fits(r.id, v, true))];
    const options = [['oneri', 'Suggested'], ...own, ...(now !== 'oneri' && !own.some(([v]) => v === now) ? [[now, now]] : [])].map(([value, label]) => {
      const over = value.includes(':') && !fits(r.id, value) ? refusal(limits, { model: value.slice(value.indexOf(':') + 1), effort: 'low' }) ?? 'outside the limits' : undefined;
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
    kept = path.join(path.dirname(file), `old-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`);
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
  say('Proofmill setup\n\nLooking at your accounts (a minute at most, no model is called)…\n');
  const found = await (o.find ?? (() => detect({ tryAccounts: true })))();
  foundLines(found).forEach((l) => say(l));
  say('');
  if (!found.some((f) => f.signedIn)) {
    say('Proofmill needs at least one account. Above, run the command of one you have a membership for, sign in, then start this setup again.');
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
      if (e instanceof SettingsError) throw new SettingsError(`${e.message}\nCorrect the file or remove it yourself; it also holds the list of projects never to be touched.`);
      throw e;
    }
  }
  const start = change(found, before, o.words ?? '');
  let s: Settings | undefined;
  if (o.save || (!o.talk && !process.stdin.isTTY)) {
    s = propose(found, start);
    settingsLines(s, found).forEach((l) => say(l));
    if (!o.save) {
      say(`\nNot saved yet. To save, add --save to the same command; put changes in quotes. ${HELP}`);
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
      say('\nLeft; nothing was saved.');
      return 1;
    }
  }

  const kept = writeSettings(s);
  say(`\nSaved: ${settingsPath()}${kept ? `\nThe earlier settings are kept: ${kept}` : ''}`);
  const dir = skillDir(s.chat);
  if (dir) {
    const r = installSkill(dir);
    say(`Chat command: ${r.file}${r.kept ? ` (the old one: ${path.basename(r.kept)})` : ''}`);
  }
  const r = await (o.sync ?? (() => syncSkills(SKILL_CACHE, loadRegistry())))();
  say(`Method notes: ${r.synced.length} downloaded, ${r.skipped.length} already there${r.failed.length ? `, ${r.failed.length} could not be downloaded (Proofmill works without them)` : ''}`);
  say(dir ? `Ready. In a ${s.chat === 'claude' ? 'Claude Code' : 'Codex'} chat, type "proofmill: I have an idea".` : 'Ready. Commands: node src/cli.ts');
  return 0;
}
