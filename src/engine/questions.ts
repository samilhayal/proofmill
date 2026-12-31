// What has to be settled before anybody plans. The chat asks the owner in rounds and writes each branch
// down with how it was settled, so nothing is silently assumed. The engine only checks that no branch is
// missing; it does not judge the answers.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DOCS_DIR } from '../papers.ts';

export const QUESTIONS_FILE = `${DOCS_DIR}/questions.md`;

export const BRANCHES: Record<string, string> = {
  who: 'for whom, and in which moment of their day',
  problem: 'what they do today without it, and what is bad about that',
  feeling: 'what they should feel',
  success: 'how we know it worked, with a number',
  first_minute: 'what happens in the first minute',
  return: 'why they open it again tomorrow',
  core: 'the one thing it must do well',
  out: 'what it will not do',
  mistakes: 'what must never happen, and what a user can do wrong',
  data: 'what it stores, where, and what happens when the user deletes it or changes phones',
  people: 'accounts, children, sharing, and what strangers can do to each other',
  money: 'what it may cost, and whether and how it earns',
  reach: 'where it runs, in which languages, and how people find it',
  taste: 'apps they love and hate, and why',
  limits: 'time, tokens, accounts and rules from outside (stores, law)',
};
/** How a branch was settled. "decided" is the chat's own choice: the owner sees it in the agreement. */
const HOW = ['user', 'found', 'decided', 'not needed'];

/** The branches without a line such as "- money (user): free, no ads". Undefined: there is no file. */
export function openBranches(repo: string): string[] | undefined {
  const file = path.join(repo, QUESTIONS_FILE);
  if (!existsSync(file)) return undefined;
  const settled = new Set([...readFileSync(file, 'utf8').matchAll(/^\s*-\s*([a-z_]+)\s*\(([a-z ]+)\)\s*:\s*\S.{2,}$/gim)].filter((m) => HOW.includes(m[2].toLowerCase().trim())).map((m) => m[1].toLowerCase()));
  return Object.keys(BRANCHES).filter((b) => !settled.has(b));
}
