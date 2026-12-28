// Every test that needs settings gets its own file, made by the real setup code from a fixed machine:
// Claude, two codex accounts and Gemini. The owner's real settings are never read.

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Found } from '../src/setup/detect.ts';
import { propose } from '../src/setup/propose.ts';
import { writeSettings } from '../src/setup/settings.ts';

const account = (id: string, cli: Found['cli'], family: Found['family'], models: string[], extra = false): Found => ({ id, cli, family, installed: true, signedIn: true, models, ...(cli === 'codex' ? { home: path.join(os.tmpdir(), `.${id}`) } : {}), ...(extra ? { extra } : {}) });

const GPT = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol'];
export const CLAUDE = account('claude', 'claude', 'claude', ['opus', 'sonnet', 'haiku']);
export const CODEX = account('codex', 'codex', 'gpt', GPT);
export const EK = account('codex-ek', 'codex', 'gpt', GPT, true);
export const AGY = account('agy', 'agy', 'gemini', ['gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-helium-high', 'gemini-helium-medium', 'gemini-helium-low']);
export const MACHINE = [CLAUDE, CODEX, EK, AGY];
export const ALL = ['claude', 'codex', 'codex-ek', 'agy'];

const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-ayar-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
process.env.PROOFMILL_SETTINGS = path.join(dir, 'settings.json');
writeSettings(propose(MACHINE, { use: ALL, block: ['Dukkan', 'Yasakli'] }));
