// Handing verified work over: real git with a bare "origin" on disk, real checks, no model.

import { BASE_FILES, NODE_TEST, repo, write } from './task-kit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { AGREEMENT_FILE, deliver, deliveryIn, type DeliverOptions } from '../src/engine/deliver.ts';
import { isPrivate, openRepo, runsOnBranch, type Gh } from '../src/engine/github.ts';
import { Store, type Risk } from '../src/store/db.ts';

const T = (name: string, body = '') => `import {test} from 'node:test';\nimport assert from 'node:assert';\ntest('${name}', () => {${body}});\n`;

interface Lab { dir: string; g: (...a: string[]) => string; store: Store; main: string; go: (x?: Partial<DeliverOptions>) => ReturnType<typeof deliver>; origin: (...a: string[]) => string; work: (files: Record<string, string>, risk?: Risk) => string }

function lab(line: string, fn: (l: Lab) => void, files: Record<string, string> = {}): void {
  const r = repo({ ...BASE_FILES, 'a.test.mjs': T('a'), [AGREEMENT_FILE]: `# Anlaşma\n\n${line}\n`, ...files });
  const g = r.g as Lab['g'];
  const bare = mkdtempSync(path.join(os.tmpdir(), 'proofmill-origin-'));
  const origin: Lab['origin'] = (...a) => spawnSync('git', a, { cwd: bare, encoding: 'utf8' }).stdout.trim();
  const store = new Store(':memory:');
  try {
    g('branch', '-M', 'main');
    origin('init', '-q', '--bare', '-b', 'main');
    g('remote', 'add', 'origin', bare);
    g('push', '-q', 'origin', 'main');
    fn({
      dir: r.dir, g, store, main: g('rev-parse', 'main').trim(), origin,
      go: (x = {}) => deliver({ repo: r.dir, store, kind: 'task', id: 1, gates: [NODE_TEST], known: () => true, ...x }),
      work(changes, risk = 'medium') {
        const base = g('rev-parse', 'HEAD').trim();
        g('checkout', '-q', '-b', 'proofmill/task-1');
        for (const [f, text] of Object.entries(changes)) write(r.dir, f, text);
        g('add', '-A'); g('commit', '-q', '-m', 'work');
        const at = g('rev-parse', 'HEAD').trim();
        g('checkout', '-q', 'main');
        store.markVerified('task', 1, at, base, risk);
        return at;
      },
    });
  } finally {
    store.close();
    for (const d of [r.dir, bare]) rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
}

test('deliver: the choice is one line of the agreement; missing or empty means leave it', () => {
  assert.equal(deliveryIn('# x\nno line'), undefined);
  assert.equal(deliveryIn('Delivery:\n'), undefined);
  assert.equal(deliveryIn('Delivery: github'), 'github');
  assert.equal(deliveryIn('- Delivery: Birleştir\r\n'), 'birlestir');
  assert.equal(deliveryIn('Delivery: push'), 'gonder');
  assert.throws(() => deliveryIn('Delivery: belki'), /must be one of/);
  assert.throws(() => deliveryIn('Delivery: branch\nDelivery: push'), /must be one of/);
});

test('deliver: joins to the main branch with its files, and pushes nothing', () => lab('Delivery: merge', (l) => {
  const at = l.work({ 'new.txt': 'x' });
  const r = l.go();
  assert.deepEqual([r.ok, r.at, r.commit], [true, 'birlestir', at], JSON.stringify(r));
  assert.equal(l.g('rev-parse', 'main').trim(), at);
  assert.equal(readFileSync(path.join(l.dir, 'new.txt'), 'utf8'), 'x');
  assert.equal(l.g('status', '--porcelain').trim(), '');
  assert.equal(l.origin('rev-parse', 'main'), l.main);
  assert.ok(l.go().ok, 'a second call finds it there');
  assert.equal(l.g('worktree', 'list').trim().split('\n').length, 1);
}));

test('deliver: pushes, on top of what origin got meanwhile, after checking both together', () => lab('Delivery: push', (l) => {
  l.work({ 'new.txt': 'x' });
  l.g('checkout', '-q', '-b', 'other'); write(l.dir, 'other.txt', 'y'); l.g('add', '-A'); l.g('commit', '-q', '-m', 'other'); l.g('push', '-q', 'origin', 'other:main'); l.g('checkout', '-q', 'main');
  const r = l.go();
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(l.origin('rev-parse', 'main'), r.commit);
  assert.equal(l.g('rev-parse', 'main').trim(), r.commit);
  assert.match(l.origin('ls-tree', '--name-only', 'main'), /new\.txt[\s\S]*other\.txt/);
}));

test('deliver: work that did not pass, or changed after it passed, stays', () => lab('Delivery: merge', (l) => {
  l.work({ 'new.txt': 'x' });
  l.g('checkout', '-q', 'proofmill/task-1'); write(l.dir, 'late.txt', 'z'); l.g('add', '-A'); l.g('commit', '-q', '-m', 'late'); l.g('checkout', '-q', 'main');
  assert.match(l.go().notes[0], /not at the commit that passed/);
  assert.match(l.go({ id: 2 }).notes[0], /did not pass/);
  assert.equal(l.g('rev-parse', 'main').trim(), l.main);
}));

test('deliver: high risk is joined here but never pushed without the owner', () => {
  lab('Delivery: push', (l) => {
    l.work({ 'new.txt': 'x' }, 'high');
    assert.match(l.go().notes[0], /never pushed without the owner/);
    assert.equal(l.origin('rev-parse', 'main'), l.main);
    assert.ok(l.go({ approved: true }).ok);
  });
  lab('Delivery: merge', (l) => { l.work({ 'new.txt': 'x' }, 'high'); assert.ok(l.go().ok); });
});

test('deliver: what breaks together with the main branch stays on its branch', () => lab('Delivery: push', (l) => {
  l.work({ 'b.test.mjs': T('together', "assert.equal(readFileSync('n.txt','utf8'),'1')").replace("import assert", "import {readFileSync} from 'node:fs';\nimport assert") });
  write(l.dir, 'n.txt', '2'); l.g('add', '-A'); l.g('commit', '-q', '-m', 'two'); l.g('push', '-q', 'origin', 'main');
  const at = l.g('rev-parse', 'main').trim();
  assert.match(l.go().notes[0], /breaks together/);
  assert.equal(l.origin('rev-parse', 'main'), at);
  assert.equal(l.g('rev-parse', 'main').trim(), at);
}, { 'n.txt': '1' }));

test('deliver: the owner\'s unpushed commits and open changes are not touched', () => lab('Delivery: push', (l) => {
  l.work({ 'new.txt': 'x' });
  write(l.dir, 'a.test.mjs', T('a2'));
  assert.match(l.go().notes[0], /not committed/);
  l.g('commit', '-qam', 'mine');
  assert.match(l.go().notes[0], /1 commit\(s\) that are not on origin/);
  assert.equal(l.origin('rev-parse', 'main'), l.main);
}));

test('deliver: an untested rule or a secret in the history is not pushed', () => {
  lab('Delivery: push', (l) => { l.work({ 'new.txt': 'x' }); assert.match(l.go().notes[0], /without a passing test: K1/); }, { 'docs/proofmill/plan.md': '- K1: a\n' });
  lab('Delivery: push', (l) => {
    l.work({ 'key.txt': `AKIA${'Q7'.repeat(8)}\n` });
    l.g('checkout', '-q', 'proofmill/task-1'); l.g('rm', '-q', 'key.txt'); l.g('commit', '-q', '-m', 'gone');
    l.store.markVerified('task', 1, l.g('rev-parse', 'HEAD').trim(), l.main, 'low'); l.g('checkout', '-q', 'main');
    assert.match(l.go().notes[0], /a commit of this work looks like it holds a secret/);
    assert.equal(l.origin('rev-parse', 'main'), l.main);
  });
});

test('deliver: work cannot choose its own delivery, and a live deployment is named', () => {
  lab('Delivery: merge', (l) => { l.work({ [AGREEMENT_FILE]: 'Delivery: push\n' }); assert.match(l.go().notes[0], /changes the delivery line/); });
  lab('Delivery: push', (l) => { l.work({ 'vercel.json': '{}' }); assert.match(l.go().notes[0], /may go live by itself \(vercel\.json\)/); });
});

test('deliver: a refused push leaves everything as it was', () => lab('Delivery: push', (l) => {
  l.work({ 'new.txt': 'x' });
  write(l.origin('rev-parse', '--absolute-git-dir'), 'hooks/pre-receive', '#!/bin/sh\necho "error: closed" >&2\nexit 1\n');
  spawnSync('chmod', ['+x', path.join(l.origin('rev-parse', '--absolute-git-dir'), 'hooks/pre-receive')]);
  const r = l.go();
  assert.equal(r.ok, false);
  assert.match(r.notes[0], /refused the push/);
  assert.equal(l.g('rev-parse', 'main').trim(), l.main);
}));

test('deliver: commits under the work that origin lacks do not go out with it', () => lab('Delivery: push', (l) => {
  l.g('checkout', '-q', '-b', 'private'); write(l.dir, 'private.txt', 'p'); l.g('add', '-A'); l.g('commit', '-q', '-m', 'private');
  l.work({ 'new.txt': 'x' });
  assert.match(l.go().notes[0], /stands on 1 commit\(s\) that are not on origin/);
  assert.equal(l.origin('rev-parse', 'main'), l.main);
  l.g('branch', '-D', 'proofmill/task-1');
  assert.equal(l.go().ok, false, 'a branch that is gone is not a success');
}));

test('deliver: an ignored file of the owner is not overwritten, and tags stay here', () => {
  lab('Delivery: merge', (l) => {
    l.work({ 'local.txt': 'from the work' });
    write(l.dir, '.git/info/exclude', 'local.txt\n.proofmill/\n'); write(l.dir, 'local.txt', 'mine');
    assert.match(l.go().notes[0], /left alone/);
    assert.equal(readFileSync(path.join(l.dir, 'local.txt'), 'utf8'), 'mine');
  });
  lab('Delivery: push', (l) => {
    l.work({ 'new.txt': 'x' }); l.g('tag', '-a', 'v1', '-m', 'v1'); l.g('config', 'push.followTags', 'true');
    assert.ok(l.go().ok);
    assert.equal(l.origin('tag'), '');
  });
});

test('deliver: a removed check, or an agreement that origin does not have, stops it', () => {
  lab('Delivery: push', (l) => {
    l.work({ 'package.json': '{"type":"module","scripts":{"test":"node --test"}}' });
    assert.match(l.go({ gates: undefined }).notes[0], /removes a check: lint/);
  }, { 'package.json': '{"type":"module","scripts":{"test":"node --test","lint":"node -e 0"}}' });
  lab('Delivery: push', (l) => {
    l.work({ 'new.txt': 'x' });
    l.g('checkout', '-q', '-b', 'other'); write(l.dir, AGREEMENT_FILE, 'Delivery: branch\n'); l.g('commit', '-qam', 'no'); l.g('push', '-q', 'origin', 'other:main'); l.g('checkout', '-q', 'main');
    assert.match(l.go().notes[0], /agreement on origin/);
  });
});

test('deliver: a second push address, or a secret that only a merge brought, stops it', () => {
  lab('Delivery: push', (l) => {
    l.work({ 'new.txt': 'x' }); l.g('remote', 'set-url', '--push', 'origin', 'https://example.invalid/else.git');
    assert.match(l.go().notes[0], /pushed to another place/);
  });
  lab('Delivery: push', (l) => {
    l.work({ 'new.txt': 'x' });
    l.g('checkout', '-q', '-b', 'side', 'main'); write(l.dir, 'side.txt', 's'); l.g('add', '-A'); l.g('commit', '-q', '-m', 'side');
    l.g('checkout', '-q', 'proofmill/task-1'); l.g('merge', '-q', '--no-commit', 'side'); write(l.dir, 'key.txt', `AKIA${'Q7'.repeat(8)}\n`); l.g('add', '-A'); l.g('commit', '-q', '-m', 'join');
    l.g('rm', '-q', 'key.txt'); l.g('commit', '-q', '-m', 'gone');
    l.store.markVerified('task', 1, l.g('rev-parse', 'HEAD').trim(), l.main, 'low'); l.g('checkout', '-q', 'main');
    assert.match(l.go().notes[0], /looks like it holds a secret/);
  });
});

test('github: the work goes out on its own branch; the main branch stays, here and there', () => lab('Delivery: github', (l) => {
  const at = l.work({ 'new.txt': 'x' }, 'high');
  const r = l.go();
  assert.deepEqual([r.ok, r.at], [true, 'github'], JSON.stringify(r));
  assert.equal(l.origin('rev-parse', 'proofmill/task-1'), at);
  assert.deepEqual([l.origin('rev-parse', 'main'), l.g('rev-parse', 'main').trim()], [l.main, l.main]);
}));

test('github: without a line only a repository known to be private gets the work', () => {
  lab('', (l) => { l.work({ 'new.txt': 'x' }); const r = l.go({ known: undefined }); assert.deepEqual([r.ok, r.at], [true, 'dal']); assert.match(r.notes[0], /no private GitHub repository/); assert.equal(l.origin('branch', '--list', 'proofmill/*'), ''); });
  lab('', (l) => { l.work({ 'new.txt': 'x' }); assert.equal(l.go({ known: () => true }).at, 'github'); });
  lab('Delivery: branch', (l) => { l.work({ 'new.txt': 'x' }); assert.equal(l.go({ known: () => true }).at, 'dal', 'a written choice counts more'); });
});

test('github: a secret, the owner\'s own commits and a workflow that deploys any branch keep it here', () => {
  lab('Delivery: github', (l) => { l.work({ 'key.txt': `AKIA${'Q7'.repeat(8)}\n` }); assert.match(l.go().notes[0], /holds a secret/); assert.equal(l.origin('branch', '--list', 'proofmill/*'), ''); });
  lab('Delivery: github', (l) => { write(l.dir, 'mine.txt', 'm'); l.g('add', '-A'); l.g('commit', '-qm', 'mine'); l.work({ 'new.txt': 'x' }); assert.match(l.go().notes[0], /1 commit\(s\) of yours/); assert.ok(l.go({ approved: true }).ok); });
  lab('Delivery: github', (l) => { l.work({ '.github/workflows/d.yml': 'on: push\njobs:\n  deploy: {}\n' }); assert.match(l.go().notes[0], /may go live by itself/); });
  assert.deepEqual(['on: [push]\njobs:', 'on:\n  push:\n    branches: [main]\njobs:', "on:\n  push:\n    branches: ['**']\njobs:", 'on:\n  push:\n    branches-ignore:\n      - x\njobs:', 'on:\n  pull_request:\njobs:', 'on:\n  push:\n    tags:\n      - v1\njobs:', 'on:\n  push:\n    branches: [proofmill/task-1]\njobs:'].map((w) => runsOnBranch(w)), [true, false, true, true, false, false, true]);
});

test('github: what may not join the main branch there is still kept there on its own branch', () => lab('Delivery: push', (l) => {
  const at = l.work({ 'new.txt': 'x' }, 'high');
  const r = l.go();
  assert.equal(r.ok, false);
  assert.match(r.notes.at(-1)!, /a copy is on GitHub/);
  assert.equal(l.origin('rev-parse', 'proofmill/task-1'), at);
  assert.equal(l.origin('rev-parse', 'main'), l.main);
}));

test('deliver: without a repository "gonder" joins on this computer and says so', () => lab('Delivery: push', (l) => {
  l.g('remote', 'remove', 'origin');
  const at = l.work({ 'new.txt': 'x' });
  const r = l.go();
  assert.deepEqual([r.ok, r.at, r.commit], [true, 'birlestir', at], JSON.stringify(r));
  assert.match(r.notes.join(), /only on this computer/);
}));

test('deliver: a night of several rounds is pushed as one, from where the night began', () => lab('Delivery: push', (l) => {
  l.work({ 'one.txt': '1' });
  l.g('checkout', '-q', 'proofmill/task-1');
  const first = l.g('rev-parse', 'HEAD').trim();
  write(l.dir, 'two.txt', '2'); l.g('add', '-A'); l.g('commit', '-qm', 'round two');
  l.store.markVerified('task', 1, l.g('rev-parse', 'HEAD').trim(), first, 'medium');
  l.g('checkout', '-q', 'main');
  assert.match(l.go().notes[0], /stands on 1 commit/);
  assert.ok(l.go({ from: l.main }).ok);
}));

test('github: a repository is opened only after a yes, always private, and never with a secret', () => lab('Delivery: push', (l) => {
  const url = l.g('remote', 'get-url', 'origin').trim();
  const bare = mkdtempSync(path.join(os.tmpdir(), 'proofmill-new-'));
  try {
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main'], { cwd: bare });
    const asked: string[][] = [];
    const gh = (seen: boolean): Gh => (args) => { asked.push(args); if (args[1] === 'create') l.g('remote', 'add', 'origin', bare); return { ok: true, out: String(seen), err: '' }; };
    assert.match(openRepo({ repo: l.dir, into: 'main', approved: true, gh: gh(true) }).lines[0], /does not say that it is private; nothing was changed|not say that it is private/);
    l.g('remote', 'remove', 'origin');
    const dry = openRepo({ repo: l.dir, into: 'main', name: 'app', gh: gh(true) });
    assert.deepEqual([dry.ok, asked.length], [false, 0]);
    assert.match(dry.lines[0], /PRIVATE/);
    assert.throws(() => openRepo({ repo: l.dir, into: 'main', name: '--public', approved: true, gh: gh(true) }), /--name/);
    const r = openRepo({ repo: l.dir, into: 'main', name: 'app', approved: true, gh: gh(true) });
    assert.ok(asked[0].includes('--private') && !asked[0].includes('--public'));
    assert.match(r.lines[0], /does not say that this repository is private/, 'an address GitHub does not vouch for gets nothing');
    assert.equal(spawnSync('git', ['branch'], { cwd: bare, encoding: 'utf8' }).stdout, '');
    write(l.dir, 'k.txt', `AKIA${'Q7'.repeat(8)}\n`); l.g('add', '-A'); l.g('commit', '-qm', 'k');
    assert.match(openRepo({ repo: l.dir, into: 'main', name: 'app', approved: true, gh: gh(true) }).lines[0], /holds a secret/);
    l.g('remote', 'set-url', 'origin', 'https://github.com/x/y.git');
    assert.deepEqual([isPrivate(l.dir, gh(true)), isPrivate(l.dir, gh(false))], [true, false]);
    assert.ok(url);
  } finally { rmSync(bare, { recursive: true, force: true, maxRetries: 3 }); }
}));

test('github: a repository not known to be private gets nothing, and a key in a binary file is seen', () => {
  lab('Delivery: github', (l) => { l.work({ 'new.txt': 'x' }); assert.match(l.go({ known: () => false }).notes[0], /not say that this repository is private/); assert.equal(l.origin('branch', '--list', 'proofmill/*'), ''); });
  lab('Delivery: github', (l) => { l.work({ 'veri.bin': `\0\x01\x02AKIA${'Q7'.repeat(8)}\0\x03` }); assert.match(l.go().notes[0], /holds a secret/); });
});

test('github: what was deleted there does not count as being there', () => lab('Delivery: github', (l) => {
  l.g('checkout', '-q', '-b', 'eski'); write(l.dir, 'mine.txt', 'm'); l.g('add', '-A'); l.g('commit', '-qm', 'mine'); l.g('push', '-q', 'origin', 'eski');
  l.origin('update-ref', '-d', 'refs/heads/eski');
  l.work({ 'new.txt': 'x' });
  assert.match(l.go().notes[0], /1 commit\(s\) of yours/);
}));
