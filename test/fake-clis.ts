// Stand-ins for the model CLIs, last on the PATH: tests that only look at how a call is built run on
// a machine without them too. The files are empty, so nothing can be started by accident.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-cli-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
for (const cli of ['claude', 'codex', 'agy']) for (const end of ['', '.exe']) writeFileSync(path.join(dir, cli + end), '');
process.env.PATH = `${process.env.PATH}${path.delimiter}${dir}`;
