// Which files a picture, a check or a verdict belongs to.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const git = (repo: string, args: string[]) => spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).stdout ?? '';
// The factory's own notes change after every check; they are not the product.
const NOT_NOTES = ['--', '.', ':(exclude)docs/proofmill'];

export const isClean = (repo: string): boolean => !git(repo, ['status', '--porcelain', ...NOT_NOTES]).trim();
/** The product's files as committed, whatever the commit is called; undefined while something is not committed. */
export const productOf = (repo: string): string | undefined => (isClean(repo) ? createHash('sha256').update(git(repo, ['ls-files', '-s', ...NOT_NOTES])).digest('hex') : undefined);
