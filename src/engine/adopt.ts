// `proofmill adopt`: an app that already exists comes under the same checks as a new one. Nothing in
// it is changed and no model is called: the engine says what it can check today, what is missing, and
// where a change would be risky. With `save` it writes the two papers every later step reads.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadGates, runGate } from '../gates/gates.ts';
import { PLAY_FILE } from '../play/play.ts';
import { TEST_FILE } from '../review/scans.ts';
import { highRiskFiles } from './task-types.ts';
import { paper } from '../papers.ts';

export interface Adoption { ready: boolean; lines: string[]; written: string[] }

const AGREEMENT = `# Existing app: agreement

## What and for whom

## What stays (behaviour, screens and data not to be touched)

## What is done in this round

## Decisions for the user (money, accounts, publishing)

## When it is finished (branch: on this computer, on its own branch · github: on GitHub, on its own branch · merge: into the main branch · push: into the main branch and to GitHub)
Delivery: github

## What cannot be tested
`;
const DESIGN = `# Design rules

Chosen direction: current design

New screens look like the ones that exist: same colours, type, spacing and components.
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
  if (git(['rev-parse', '--verify', 'HEAD']).status !== 0) return { ready: false, written, lines: ['✗ not a git repository, or it has no commit; commit how it is today first'] };
  const files = git(['ls-files']).stdout.split('\n').filter(Boolean);
  const dirty = !!git(['status', '--porcelain']).stdout.trim();
  say(!dirty, dirty ? 'there are changes that are not committed; workers do not see them' : 'all changes are committed');
  const code = files.filter((f) => /\.(ts|tsx|js|jsx|mjs|py|sql|swift|kt|dart|go|rs|vue|svelte)$/.test(f));
  const tests = files.filter((f) => TEST_FILE.test(f));
  lines.push(`  ${code.length} code files, ${tests.length} test files`);

  const gates = loadGates(repo);
  const saved = existsSync(path.join(repo, 'proofmill.gates.json'));
  const hasTest = gates.some((g) => g.kind === 'test');
  say(hasTest, hasTest ? `test command found: ${gates.map((g) => g.name).join(', ')}` : 'no test command: first write a few tests that hold how it behaves today (the most important path of a user), then new work');
  if (hasTest) say(saved, saved ? 'checks approved' : 'checks not approved: gates --repo D --check, then --save');
  if (hasTest && o.runTests !== false) for (const g of gates.filter((x) => x.kind !== 'play')) {
    const r = runGate(repo, g);
    // What is red today stays known as red: a task is only judged by what it makes worse.
    say(r.ok, r.ok ? `${g.name} passes today` : `${g.name} does not pass today (${(r.reason ?? '').split('\n')[0]}); an old fault is not held against new work, but fixing it first makes the work easier`, false);
  }
  const robot = existsSync(path.join(repo, PLAY_FILE));
  say(robot, robot ? 'the robot tries the screens' : `no robot (${PLAY_FILE}): screen work cannot be tested. Write how the app is started and today's main path`, false);
  const risky = highRiskFiles(files);
  if (risky.length) lines.push(`  places that need care (${risky.length}), a change there counts as high risk: ${[...new Set(risky.map((f) => path.posix.dirname(f)))].slice(0, 6).join(', ')}`);

  for (const [kind, text] of [['agreement', AGREEMENT], ['design', DESIGN]] as const) {
    const name = path.posix.basename(paper(repo, kind));
    const file = path.join(repo, 'docs', 'proofmill', name);
    if (existsSync(file)) { lines.push(`✓ ${name} is there`); continue; }
    if (!o.save) { say(false, `docs/proofmill/${name} is missing; --save writes it`); continue; }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text, { flag: 'wx' });
    written.push(`docs/proofmill/${name}`);
  }
  return { ready, lines, written };
}
