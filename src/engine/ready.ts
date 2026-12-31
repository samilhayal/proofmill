// `proofmill ready`: is this a finished product or a first try? Every line is measured by the engine or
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
import { lineId, readNeeds, WAIVABLE } from './needs.ts';
import { leftoverLine, leftovers, standing, type Leftover } from './leftover.ts';
import { passedNames, rulesIn, rulesWithoutTest } from './rules.ts';
import { paper, papersOf } from '../papers.ts';

export const READY_FILE = papersOf('product')[0];
const RESULT = path.join('.proofmill', 'tam.json');
const LOOK = path.join('.proofmill', 'ekran.json');

export type LineState = 'tamam' | 'eksik' | 'muaf' | 'senin';
export interface ReadyLine { id: string; label: string; state: LineState; note: string }
export interface Ready { ok: boolean; commit: string; product?: string; lines: ReadyLine[]; /** Findings of the reviews that still have to be fixed; not kept in the file. */ unfixed?: Leftover[] }

const STATES: [id: string, label: string][] = [
  ['state-first-opening', 'First opening'], ['state-empty', 'Empty screen'], ['state-loading', 'While waiting'], ['state-error', 'Error'], ['state-offline', 'Without internet'],
];
/** An app without a network has no slow, failed or offline screen; not every app goes to a store. */
const MAY_WAIVE = new Set<string>(WAIVABLE);

const git = (repo: string, args: string[]) => spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).stdout ?? '';
export const headOf = (repo: string): string => git(repo, ['rev-parse', 'HEAD']).trim();
/** The product, and the papers it is measured by: a new rule or a taken back excuse asks for a new check. */
const basisOf = (repo: string): string | undefined => {
  const product = productOf(repo);
  const papers = ['docs/proofmill/plan.md', paper(repo, 'design'), paper(repo, 'product')].map((f) => { try { return readFileSync(path.join(repo, f), 'utf8'); } catch { return ''; } });
  return product && createHash('sha256').update(JSON.stringify([product, ...papers, ...(readNeeds(repo)?.skip ?? [])])).digest('hex');
};

/** What the owner agreed to leave out, and the "- privacy: not needed, because ..." lines of the project. */
export function waivers(repo: string): Map<string, string> {
  const file = path.join(repo, paper(repo, 'product'));
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  return new Map([...(readNeeds(repo)?.skip ?? []).map((s): [string, string] => [s.id, s.why]), ...[...text.matchAll(/^\s*-\s*([a-z-]+):\s*(?:not needed|gerekmez),?\s*(?:because\s*|çünkü\s*)?(\S.{5,})$/gmu)].filter((m) => MAY_WAIVE.has(lineId(m[1]))).map((m): [string, string] => [lineId(m[1]), m[2].trim()])]);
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

/** What `ready` found for these very files; undefined when it has not been asked since. */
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
  add('commit', 'Every change committed', clean, clean ? 'the working folder is clean' : 'there are changes that are not committed; what is measured would not be what is delivered');
  const design = docs(path.posix.basename(paper(repo, 'design')));
  add('direction', 'Design direction chosen', CHOSEN.test(design), CHOSEN.test(design) ? 'the user\'s choice is written down' : `not written down; ${CHOSEN_HINT}`);

  let robot: PlayResult | undefined;
  const hasPlay = existsSync(path.join(repo, PLAY_FILE));
  if (!hasPlay) add('robot', 'Robot in every screen size', false, `${PLAY_FILE} is missing; the robot tried no screen`);
  else {
    say('the robot plays in every screen size');
    let r: PlayResult;
    try {
      r = await (o.play ?? ((d) => play(d, { whole: true })))(repo);
    } catch (e) {
      r = { ok: false, problems: [(e as Error).message.split('\n')[0]], notes: [], shots: [], taps: 0 };
    }
    robot = r;
    add('robot', 'Robot: every screen size, accessibility, opening speed', r.ok, r.ok ? `${r.shots.length} screens, no problems` : `${r.problems.length} problems: ${r.problems.slice(0, 4).join(' | ')}`);
    const c = (() => { try { return loadPlay(repo); } catch { return undefined; } })();
    const allowed = c?.design?.allow ?? {};
    if (r.tells) add('design-signs', 'No signs of a template in the design', !r.tells.length, r.tells.length ? `${r.tells.length} kind(s): ${r.tells.slice(0, 5).join(' | ')}. Fix them, or name the one the chosen direction wants in ${PLAY_FILE}: "design": {"allow": {"name": "reason"}}` : `none of the known ones${Object.keys(allowed).length ? `; wanted here: ${Object.entries(allowed).map(([k, why]) => `${k} (${why})`).join(', ')}` : ''}`);
    add('few-words', 'Words per screen are measured', !!c?.words, c?.words ? `at most ${c.words.max} words` : `no limit; ${PLAY_FILE}: "words": {"max": 45}`);
    for (const [id, label] of STATES) {
      const f = c?.flows.find((x) => x.name === id);
      // A flow with the right name that never makes the state proves nothing.
      const need = { 'state-loading': ['slow'], 'state-error': ['fail'], 'state-offline': ['offline'] }[id];
      // What the user sees has to be checked after the state is made, not before, and while it lasts.
      const made = f && need ? f.steps.findIndex((s) => 'net' in s && need.includes(s.net)) : 0;
      const after = f?.steps.slice(made + (need ? 1 : 0)) ?? [];
      const over = need ? after.findIndex((s) => 'net' in s) : -1;
      const real = made >= 0 && (over < 0 ? after : after.slice(0, over)).some((s) => 'expect' in s);
      const broke = r.problems.some((p) => p.includes(`· ${id}:`));
      add(id, `State: ${label}`, real && !broke, !f ? `no robot flow ("${id}")` : !real ? `the flow does not show this state (it needs ${need ? `a {"net":"${need[0]}"} step and ` : ''}an "expect" after it)` : broke ? 'the flow does not pass' : 'shown by the robot');
    }
  }
  say('the tests are running');
  const gates = loadGates(repo);
  const measure = (g: Gate) => { const r = runGate(repo, g); return r.fault ? runGate(repo, g) : r; };
  // The robot has already played every flow, in more sizes than its own check does.
  const runs = new Map<string, GateResult>(gates.map((g) => [g.name, g.kind === 'play' && robot ? { gate: g.name, kind: g.kind, ok: robot.ok, exitCode: robot.ok ? 0 : 1, text: '', stateId: '', valid: true, ...(robot.ok ? {} : { reason: 'the robot found problems' }) } : measure(g)]));
  const red = [...runs].filter(([, r]) => !r.ok);
  add('tests', 'All tests', gates.length > 0 && !red.length, red.length ? red.map(([n, r]) => `${n}: ${r.fault ? `may be a ${COMPUTER} (${r.fault}): ` : ''}${(r.reason ?? 'does not pass').split('\n')[0]}`).join('; ') : gates.length ? `${gates.length} checks pass` : 'no tests at all');
  const rules = rulesIn(repo);
  const passed = passedNames(repo, gates, runs, files.filter((f) => TEST_FILE.test(f)));
  const bare = rulesWithoutTest(rules, passed);
  add('rules', 'Every rule of the plan tested', rules.length > 0 && !bare.length, !rules.length ? 'the plan has no numbered rules' : bare.length ? `without a passing test: ${bare.map((r) => r.id).join(', ')}` : `${rules.length} rules`);

  const found = standing(openFindings(repo, o.keepIn ?? repo, o.store), passed);
  // What only the owner can settle does not hold up the work, unless it is serious.
  const waits = found.owner.filter((f) => f.severity === 'critical' || f.severity === 'high');
  const todo = [found.unsorted.length && `${found.unsorted.length} finding(s) not looked at (leftovers)`, found.unfixed.length && `${found.unfixed.length} finding(s) not fixed: ${found.unfixed.slice(0, 4).map((f) => f.tag).join(', ')}`, waits.length && `${waits.length} serious finding(s) wait for the user's decision`].filter(Boolean);
  add('leftovers', 'Findings left by the reviews', !todo.length, todo.length ? todo.join('; ') : 'no open findings');
  lines.push(...found.owner.map((f) => ({ id: 'leftovers-decision', label: 'Finding that waits for your decision', state: 'senin' as const, note: leftoverLine(f) })));
  if (found.left.length) lines.push({ id: 'leftovers-left', label: 'Small findings left on purpose', state: 'muaf', note: found.left.map(leftoverLine).join(' | ') });

  const look = readJson<{ product: string; ok: boolean }>(path.join(repo, LOOK));
  const seen = !!look?.product && look.product === productOf(repo);
  add('looked', 'Another model looked at the screens', seen && look!.ok, !seen ? 'the screens of this version were not looked at: look' : look!.ok ? 'nothing serious' : 'serious points: docs/proofmill/screen-review.md');

  // Tests and notes may say anything; what ships may not hold leftovers.
  const shipped = files.filter((f) => /\.(ts|tsx|js|jsx|mjs|html|vue|svelte)$/.test(f) && !TEST_FILE.test(f) && !/(^|\/)(docs|scripts|test|tests|e2e)\//.test(f));
  const left = shipped.filter((f) => /lorem ipsum|\b(TODO|FIXME|coming soon|placeholder text)\b|çok yakında/i.test(text(f)));
  add('half-done', 'No traces of half-done work', !left.length, left.length ? `traces of half-done work: ${left.slice(0, 5).join(', ')}` : 'no TODO, "coming soon" or sample text');

  const app = readJson<Expo>(path.join(repo, 'app.json'))?.expo;
  const there = (f: string | undefined) => !!f && existsSync(path.join(repo, f));
  if (app) {
    add('icon', 'App icon', there(app.icon), there(app.icon) ? app.icon! : 'app.json has no "icon", or its file is missing');
    const splash = !!app.splash || JSON.stringify(app.plugins ?? []).includes('expo-splash-screen');
    const missing = [!app.name && 'name', !app.version && 'version', !app.ios?.bundleIdentifier && !app.android?.package && 'app identifier', !splash && 'splash screen'].filter(Boolean);
    add('identity', 'App identity', !missing.length, missing.length ? `missing in app.json: ${missing.join(', ')}` : `${app.name} ${app.version}`);
  } else {
    const pages = files.filter((f) => /\.html$|(^|\/)(layout|_document|_app|root)\.[jt]sx?$|(^|\/)metadata\./.test(f)).map(text).join('\n');
    const icon = /rel=["'][^"']*icon/.test(pages) || files.some((f) => /(^|\/)(favicon|icon)\.(ico|svg|png)$/.test(f));
    add('icon', 'Site icon', icon, icon ? 'there' : 'no tab icon');
    const missing = [!/<html[^>]*\blang=/.test(pages) && 'language (lang)', !/name=["']viewport["']|viewport/.test(pages) && 'viewport', !/og:image|openGraph/.test(pages) && 'share picture (og:image)'].filter(Boolean);
    add('identity', 'Page identity', !missing.length, missing.length ? `missing: ${missing.join(', ')}` : 'language, viewport and share picture are there');
  }
  const privacy = files.filter((f) => /(privacy|gizlilik)[^/]*\.(md|html|tsx?|jsx?)$|(privacy|gizlilik)\//i.test(f) && !TEST_FILE.test(f));
  add('privacy', 'Privacy page', !!privacy.length, privacy[0] ?? 'missing');
  if (app) {
    const store = files.filter((f) => /^(store|magaza|docs\/proofmill\/(?:store|magaza))\/.*\.(png|jpe?g)$/i.test(f));
    add('store', 'Store pictures', store.length >= 3, store.length >= 3 ? `${store.length} pictures` : `${store.length} pictures, at least 3 are needed: docs/proofmill/store/`);
    lines.push({ id: 'real-phone', label: 'Try it on a real phone', state: 'senin', note: 'the robot cannot do this' }, { id: 'store-approval', label: 'Store approval', state: 'senin', note: 'only the account\'s owner can apply and answer' });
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
  ...r.lines.map((l) => `${MARK[l.state]} ${l.label}: ${l.state === 'muaf' ? 'not needed, ' : ''}${l.note}`),
  r.ok ? `full product${r.lines.some((l) => l.state === 'senin') ? '; ☐ lines are steps for the user' : ''}${r.lines.some((l) => l.state === 'muaf') ? '; tell the user the reasons on the · lines' : ''}` : `${r.lines.filter((l) => l.state === 'eksik').length} missing; the work does not count as finished`,
];
