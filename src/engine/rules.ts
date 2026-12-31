// The plan's numbered rules ("- K3: an empty title is refused") and the project's shared decisions.
// A rule counts as covered only when a test or robot flow that carries its number in its name ran and
// passed. The number is matched by the engine, so nobody's word is needed for it.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Gate, GateResult } from '../gates/gates.ts';
import { loadPlay, PLAY_FILE } from '../play/play.ts';
import { section } from './prompts.ts';
import { TaskError } from './task-types.ts';
import { paper } from '../papers.ts';

/** The plan names the rules and the texts on the screen. */
export const PLAN_FILE = 'docs/proofmill/plan.md';
/** Words and decisions every part of the project shares. */

const DECISIONS_MAX_CHARS = 6_000;

export interface PlanRule {
  id: string;
  text: string;
  /** Marked "(untestable)" in the plan: no test is asked for, the report names it. */
  untestable: boolean;
}

/** A rule of the plan, or an open finding of a review (leftover.ts). */
export const RULE_ID = /^(?:K\d{1,3}|B\d{1,9}-[0-9a-f]{4})$/;
const RULE_LINE = /^\s*(?:[-*+]\s+)?\*{0,2}(K\d{1,3})\*{0,2}\s*(\((?:untestable|denenemez)\))?\s*:\*{0,2}\s*(\S.*)$/;

/** Numbered rules of a plan; an indented next line belongs to the rule above it. */
export function planRules(plan: string): PlanRule[] {
  const rules: PlanRule[] = [];
  let open = false;
  for (const line of plan.split(/\r?\n/)) {
    const m = RULE_LINE.exec(line);
    if (m) {
      if (rules.some((r) => r.id === m[1])) throw new TaskError(`the plan has two rules named ${m[1]}`);
      rules.push({ id: m[1], text: m[3].trim(), untestable: !!m[2] });
      open = true;
    } else if (open && /^\s+\S/.test(line)) rules.at(-1)!.text += ` ${line.trim()}`;
    else open = false;
  }
  return rules;
}

export const readIf = (dir: string, file: string) => {
  const full = path.join(dir, file);
  return existsSync(full) ? readFileSync(full, 'utf8') : '';
};

export const rulesIn = (dir: string): PlanRule[] => planRules(readIf(dir, PLAN_FILE));

/** The rules a task names, from the plan in its own copy. */
export function pickRules(dir: string, ids: string[], findings: () => PlanRule[] = () => []): PlanRule[] {
  const all = ids.length ? [...rulesIn(dir), ...(ids.some((id) => id.startsWith('B')) ? findings() : [])] : [];
  return [...new Set(ids)].map((id) => {
    const rule = all.find((r) => r.id === id);
    if (!rule && id.startsWith('B')) throw new TaskError(`finding ${id} is not open in this project; see: leftovers`);
    if (!rule) throw new TaskError(`rule ${id} is not in ${PLAN_FILE} at the starting commit; write it there as "- ${id}: ..." and commit the plan`);
    return rule;
  });
}

/** The rules as part of the request, so whoever writes, tests or reviews reads the same words. */
export const withRules = (request: string, rules: PlanRule[]): string => {
  const lines = (title: string, of: PlanRule[]) => (of.length ? `\n\n${title}:\n${of.map((r) => `- ${r.id}${r.untestable ? ' (cannot be tested here)' : ''}: ${r.text}`).join('\n')}` : '');
  return `${request}${lines('Rules of the plan this work must meet', rules.filter((r) => r.id.startsWith('K')))}${lines('Findings of a review this work must close', rules.filter((r) => !r.id.startsWith('K')))}`;
};

const carries = (name: string, id: string) => new RegExp(`(?<![A-Za-z0-9])${id}(?![A-Za-z0-9])`).test(name);

export const rulesWithoutTest = (rules: PlanRule[], names: string[]): PlanRule[] => rules.filter((r) => !r.untestable && !names.some((n) => carries(n, r.id)));

const TITLE = /(?:\b(?:it|test)(?:\.(?!skip|todo)\w+)*|\))\s*\(\s*(['"`])(.+?)\1|\bdef\s+(test_\w+)|\bfunc\s+(Test\w+)/g;

/** Test names as written in a source file. */
export const titlesIn = (source: string): string[] => [...source.matchAll(TITLE)].map((m) => m[2] ?? m[3] ?? m[4]);

export const flowNames = (dir: string): string[] => (existsSync(path.join(dir, PLAY_FILE)) ? loadPlay(dir).flows.map((f) => f.name) : []);

/**
 * Names of the tests and robot flows that ran and passed in `runs`. A runner that does not list its
 * tests is trusted only when everything passed and nothing was skipped; then the names come from the files.
 */
export function passedNames(dir: string, gates: Gate[], runs: Map<string, GateResult>, testFiles: string[]): string[] {
  const out: string[] = [];
  for (const g of gates) {
    const r = runs.get(g.name);
    if (!r?.valid) continue;
    if (g.kind === 'play' && r.ok) out.push(...flowNames(dir));
    if (g.kind !== 'test' || !r.tests) continue;
    if (r.tests.ranNames) out.push(...r.tests.ranNames.filter((n) => !r.tests!.failedNames.some((f) => f === n || f.endsWith(n))));
    else if (r.ok && r.tests.executed === r.tests.total) out.push(...testFiles.flatMap((f) => titlesIn(readIf(dir, f))));
  }
  return out;
}

/** The shared words and decisions as a prompt section; "" when the project has none. */
export function decisionsSection(dir: string): string {
  const text = readIf(dir, paper(dir, 'decisions')).trim();
  const filled = text.split('\n').some((l) => l.trim() && !l.startsWith('#')); // the empty form says nothing
  return filled ? section('decisions', `Words and decisions this whole project shares. Use the same names and do not go against them.\n${text.slice(0, DECISIONS_MAX_CHARS)}`) : '';
}

/** Characters of the decisions file that no worker sees. */
export const decisionsCut = (dir: string): number => Math.max(0, readIf(dir, paper(dir, 'decisions')).trim().length - DECISIONS_MAX_CHARS);
