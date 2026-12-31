#!/usr/bin/env node
// The first step: `npx -y --allow-git=all github:<owner>/proofmill`, or `node setup.mjs` in a clone.
// Plain JavaScript on purpose: an older Node cannot read the TypeScript files and would only print
// a confusing error.
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fromCache, settle } from './src/setup/settle.mjs';

const stop = (text) => {
  console.error(text);
  process.exit(1);
};
if (Number(process.versions.node.split('.')[0]) < 24) stop(`Proofmill needs Node.js 24 or newer; you have ${process.versions.node}. Update it from https://nodejs.org, then run this again.`);
if (spawnSync('git', ['--version'], { windowsHide: true }).status !== 0) stop('Proofmill needs git. Install it from https://git-scm.com, then run this again.');

let home = path.dirname(fileURLToPath(import.meta.url));
if (fromCache(home)) {
  const to = process.env.PROOFMILL_APP || path.join(os.homedir(), '.proofmill', 'app');
  try {
    console.log(`${settle(home, to).updated ? 'Updated' : 'Installed'}: ${to}\n`);
  } catch (e) {
    stop(`Proofmill could not be installed: ${e.message}`);
  }
  home = to;
}
process.argv.splice(2, 0, 'setup');
await import(pathToFileURL(path.join(home, 'src', 'cli.ts')).href);
