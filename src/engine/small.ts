// `proofmill check`: what a small change by the chat did, without a model. The project's checks and
// the robot run on the project as it was and as it is now; what broke is said, and every screen the
// robot photographed is put side by side. Added because the first real app broke on such a change,
// made after the factory was done (2026-12-29).

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { baselineOf, compareOtherGate, compareToBaseline } from '../gates/baseline.ts';
import { loadGates, runGate, type Gate, type GateResult } from '../gates/gates.ts';
import { PLAY_DIR } from '../play/play.ts';
import { ensureNoPushHooks, linkNodeModules, resolveCommit, withReadWorktree } from '../worktree/worktree.ts';
import { makeGit } from './task-run.ts';
import { TaskError } from './task-types.ts';

export const COMPARE_DIR = path.join('.proofmill', 'comparison');

export interface SmallCheck {
  ok: boolean;
  before: string;
  files: string[];
  gates: { name: string; ok: boolean; note: string }[];
  /** Picture names by what happened to them. */
  changed: string[];
  added: string[];
  gone: string[];
  same: number;
  page?: string;
}

const pictures = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.png')).sort() : []);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** `since`: the commit to compare with; default the last one, or the one before it when nothing is open. */
export async function smallCheck(repo: string, o: { since?: string; gates?: Gate[]; say?: (l: string) => void } = {}): Promise<SmallCheck> {
  const say = o.say ?? (() => {});
  const git = makeGit(ensureNoPushHooks(repo));
  const open = git(repo, ['status', '--porcelain', '--untracked-files=all']).out.trim();
  const ref = o.since ?? (open ? 'HEAD' : 'HEAD~1');
  let before: string;
  try {
    before = resolveCommit(repo, ref);
  } catch {
    throw new TaskError(`no commit "${ref}" to compare with`);
  }
  const files = [...new Set([
    ...git(repo, ['-c', 'core.quotePath=false', 'diff', '--name-only', before]).out.split('\n'),
    ...git(repo, ['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard']).out.split('\n'),
  ])].filter((f) => f && !f.startsWith('.proofmill/'));
  if (!files.length) throw new TaskError(`nothing changed since ${before.slice(0, 8)}`);

  const out = path.join(repo, COMPARE_DIR);
  rmSync(out, { recursive: true, force: true });
  for (const d of ['before', 'now']) mkdirSync(path.join(out, d), { recursive: true });
  const keep = (dir: string, name: string) => { for (const f of pictures(path.join(dir, PLAY_DIR))) cpSync(path.join(dir, PLAY_DIR, f), path.join(out, name, f)); };

  const gates = o.gates ?? loadGates(repo);
  if (!gates.length) throw new TaskError('no checks in this project; see proofmill gates --repo');
  say(`measuring the earlier version (${before.slice(0, 8)})`);
  const was = await withReadWorktree(repo, before, async (wt) => {
    linkNodeModules(wt);
    const r = new Map<string, GateResult>((o.gates ?? loadGates(wt.dir)).map((g) => [g.name, runGate(wt.dir, g)]));
    keep(wt.dir, 'before');
    return r;
  });
  say('testing the present version');
  rmSync(path.join(repo, PLAY_DIR), { recursive: true, force: true }); // never show pictures of an earlier run
  const res: SmallCheck = { ok: true, before, files, gates: [], changed: [], added: [], gone: [], same: 0 };
  for (const g of gates) {
    const now = runGate(repo, g);
    const old = was.get(g.name);
    const v = g.kind === 'test' && old ? compareToBaseline(baselineOf(old), now) : compareOtherGate(old, now);
    res.gates.push({ name: g.name, ok: !v.blocking, note: now.ok ? 'passed' : v.blocking ? v.reason : `it was red before too: ${now.reason ?? ''}` });
    if (v.blocking) res.ok = false;
  }
  for (const name of was.keys()) if (!gates.some((g) => g.name === name)) { res.ok = false; res.gates.push({ name, ok: false, note: 'this change removes the check' }); }
  keep(repo, 'now');

  const [a, b] = ['before', 'now'].map((d) => pictures(path.join(out, d)));
  for (const f of b) {
    if (!a.includes(f)) res.added.push(f);
    else if (readFileSync(path.join(out, 'before', f)).equals(readFileSync(path.join(out, 'now', f)))) res.same++;
    else res.changed.push(f);
  }
  res.gone = a.filter((f) => !b.includes(f));
  if (a.length || b.length) {
    const cell = (d: string, f: string, there: boolean) => `<figure><figcaption>${d === 'before' ? 'Before' : 'Now'}</figcaption>${there ? `<img src="${d}/${encodeURIComponent(f)}" alt="">` : '<p>none</p>'}</figure>`;
    const rows = (title: string, list: string[]) => (list.length ? `<h2>${title} (${list.length})</h2>${list.map((f) => `<h3>${esc(f.replace(/\.png$/, ''))}</h3><div>${cell('before', f, a.includes(f))}${cell('now', f, b.includes(f))}</div>`).join('')}` : '');
    res.page = path.join(out, 'index.html');
    writeFileSync(res.page, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Before and now</title><style>body{font:16px system-ui;margin:24px;background:#fff;color:#111}div{display:flex;gap:16px;align-items:start}figure{margin:0;flex:1;max-width:640px}img{max-width:100%;border:1px solid #999}</style><h1>Before and now</h1>${rows('Changed', res.changed)}${rows('New', res.added)}${rows('Gone', res.gone)}<p>The same: ${res.same}</p></html>\n`);
  }
  return res;
}
