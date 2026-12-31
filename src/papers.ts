// The files in docs/proofmill. Projects begun before the names became English keep their first ones:
// those are read wherever the new one is not there.

import { existsSync } from 'node:fs';
import path from 'node:path';

export const DOCS_DIR = 'docs/proofmill';
const NAMES = {
  agreement: ['agreement.md', 'anlasma.md'],
  design: ['design.md', 'tasarim.md'],
  decisions: ['decisions.md', 'kararlar.md'],
  parts: ['parts.json', 'parcalar.json'],
  product: ['full-product.md', 'tam-urun.md'],
  directions: ['directions', 'yonler'],
} as const;
export type Paper = keyof typeof NAMES;

/** Every path this paper may have, today's first. */
export const papersOf = (name: Paper): string[] => NAMES[name].map((f) => `${DOCS_DIR}/${f}`);
/** The path to use in `dir`, relative to it. */
export const paper = (dir: string, name: Paper): string => papersOf(name).find((f) => existsSync(path.join(dir, f))) ?? papersOf(name)[0];
