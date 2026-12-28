// Handing verified work over: real git with a bare "origin" on disk, real checks, no model.

import { BASE_FILES, NODE_TEST, repo, write } from './task-kit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { AGREEMENT_FILE, deliver, deliveryIn, type DeliverOptions } from '../src/engine/deliver.ts';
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
      go: (x = {}) => deliver({ repo: r.dir, store, kind: 'task', id: 1, gates: [NODE_TEST], ...x }),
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
  assert.equal(deliveryIn('# x\nno line'), 'dal');
  assert.equal(deliveryIn('Teslim:\n'), 'dal');
  assert.equal(deliveryIn('- Teslim: Birleştir\r\n'), 'birlestir');
  assert.equal(deliveryIn('Delivery: push'), 'gonder');
  assert.throws(() => deliveryIn('Teslim: belki'), /must be one of/);
  assert.throws(() => deliveryIn('Teslim: dal\nTeslim: gonder'), /must be one of/);
});

test('deliver: joins to the main branch with its files, and pushes nothing', () => lab('Teslim: birlestir', (l) => {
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

test('deliver: pushes, on top of what origin got meanwhile, after checking both together', () => lab('Teslim: gonder', (l) => {
  l.work({ 'new.txt': 'x' });
  l.g('checkout', '-q', '-b', 'other'); write(l.dir, 'other.txt', 'y'); l.g('add', '-A'); l.g('commit', '-q', '-m', 'other'); l.g('push', '-q', 'origin', 'other:main'); l.g('checkout', '-q', 'main');
  const r = l.go();
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(l.origin('rev-parse', 'main'), r.commit);
  assert.equal(l.g('rev-parse', 'main').trim(), r.commit);
  assert.match(l.origin('ls-tree', '--name-only', 'main'), /new\.txt[\s\S]*other\.txt/);
}));

test('deliver: work that did not pass, or changed after it passed, stays', () => lab('Teslim: birlestir', (l) => {
  l.work({ 'new.txt': 'x' });
  l.g('checkout', '-q', 'proofmill/task-1'); write(l.dir, 'late.txt', 'z'); l.g('add', '-A'); l.g('commit', '-q', '-m', 'late'); l.g('checkout', '-q', 'main');
  assert.match(l.go().notes[0], /not at the commit that passed/);
  assert.match(l.go({ id: 2 }).notes[0], /did not pass/);
  assert.equal(l.g('rev-parse', 'main').trim(), l.main);
}));

test('deliver: high risk is joined here but never pushed without the owner', () => {
  lab('Teslim: gonder', (l) => {
    l.work({ 'new.txt': 'x' }, 'high');
    assert.match(l.go().notes[0], /never pushed without the owner/);
    assert.equal(l.origin('rev-parse', 'main'), l.main);
    assert.ok(l.go({ approved: true }).ok);
  });
  lab('Teslim: birlestir', (l) => { l.work({ 'new.txt': 'x' }, 'high'); assert.ok(l.go().ok); });
});

test('deliver: what breaks together with the main branch stays on its branch', () => lab('Teslim: gonder', (l) => {
  l.work({ 'b.test.mjs': T('together', "assert.equal(readFileSync('n.txt','utf8'),'1')").replace("import assert", "import {readFileSync} from 'node:fs';\nimport assert") });
  write(l.dir, 'n.txt', '2'); l.g('add', '-A'); l.g('commit', '-q', '-m', 'two'); l.g('push', '-q', 'origin', 'main');
  const at = l.g('rev-parse', 'main').trim();
  assert.match(l.go().notes[0], /breaks together/);
  assert.equal(l.origin('rev-parse', 'main'), at);
  assert.equal(l.g('rev-parse', 'main').trim(), at);
}, { 'n.txt': '1' }));

test('deliver: the owner\'s unpushed commits and open changes are not touched', () => lab('Teslim: gonder', (l) => {
  l.work({ 'new.txt': 'x' });
  write(l.dir, 'a.test.mjs', T('a2'));
  assert.match(l.go().notes[0], /not committed/);
  l.g('commit', '-qam', 'mine');
  assert.match(l.go().notes[0], /1 commit\(s\) that are not on origin/);
  assert.equal(l.origin('rev-parse', 'main'), l.main);
}));

test('deliver: an untested rule or a secret in the history is not pushed', () => {
  lab('Teslim: gonder', (l) => { l.work({ 'new.txt': 'x' }); assert.match(l.go().notes[0], /without a passing test: K1/); }, { 'docs/proofmill/plan.md': '- K1: a\n' });
  lab('Teslim: gonder', (l) => {
    l.work({ 'key.txt': `AKIA${'Q7'.repeat(8)}\n` });
    l.g('checkout', '-q', 'proofmill/task-1'); l.g('rm', '-q', 'key.txt'); l.g('commit', '-q', '-m', 'gone');
    l.store.markVerified('task', 1, l.g('rev-parse', 'HEAD').trim(), l.main, 'low'); l.g('checkout', '-q', 'main');
    assert.match(l.go().notes[0], /a commit of this work looks like it holds a secret/);
    assert.equal(l.origin('rev-parse', 'main'), l.main);
  });
});

test('deliver: work cannot choose its own delivery, and a live deployment is named', () => {
  lab('Teslim: birlestir', (l) => { l.work({ [AGREEMENT_FILE]: 'Teslim: gonder\n' }); assert.match(l.go().notes[0], /changes the delivery line/); });
  lab('Teslim: gonder', (l) => { l.work({ 'vercel.json': '{}' }); assert.match(l.go().notes[0], /may go live by itself \(vercel\.json\)/); });
});

test('deliver: a refused push leaves everything as it was', () => lab('Teslim: gonder', (l) => {
  l.work({ 'new.txt': 'x' });
  write(l.origin('rev-parse', '--absolute-git-dir'), 'hooks/pre-receive', '#!/bin/sh\necho "error: closed" >&2\nexit 1\n');
  spawnSync('chmod', ['+x', path.join(l.origin('rev-parse', '--absolute-git-dir'), 'hooks/pre-receive')]);
  const r = l.go();
  assert.equal(r.ok, false);
  assert.match(r.notes[0], /refused the push/);
  assert.equal(l.g('rev-parse', 'main').trim(), l.main);
}));

test('deliver: commits under the work that origin lacks do not go out with it', () => lab('Teslim: gonder', (l) => {
  l.g('checkout', '-q', '-b', 'private'); write(l.dir, 'private.txt', 'p'); l.g('add', '-A'); l.g('commit', '-q', '-m', 'private');
  l.work({ 'new.txt': 'x' });
  assert.match(l.go().notes[0], /stands on 1 commit\(s\) that are not on origin/);
  assert.equal(l.origin('rev-parse', 'main'), l.main);
  l.g('branch', '-D', 'proofmill/task-1');
  assert.equal(l.go().ok, false, 'a branch that is gone is not a success');
}));

test('deliver: an ignored file of the owner is not overwritten, and tags stay here', () => {
  lab('Teslim: birlestir', (l) => {
    l.work({ 'local.txt': 'from the work' });
    write(l.dir, '.git/info/exclude', 'local.txt\n.proofmill/\n'); write(l.dir, 'local.txt', 'mine');
    assert.match(l.go().notes[0], /left alone/);
    assert.equal(readFileSync(path.join(l.dir, 'local.txt'), 'utf8'), 'mine');
  });
  lab('Teslim: gonder', (l) => {
    l.work({ 'new.txt': 'x' }); l.g('tag', '-a', 'v1', '-m', 'v1'); l.g('config', 'push.followTags', 'true');
    assert.ok(l.go().ok);
    assert.equal(l.origin('tag'), '');
  });
});

test('deliver: a removed check, or an agreement that origin does not have, stops it', () => {
  lab('Teslim: gonder', (l) => {
    l.work({ 'package.json': '{"type":"module","scripts":{"test":"node --test"}}' });
    assert.match(l.go({ gates: undefined }).notes[0], /removes a check: lint/);
  }, { 'package.json': '{"type":"module","scripts":{"test":"node --test","lint":"node -e 0"}}' });
  lab('Teslim: gonder', (l) => {
    l.work({ 'new.txt': 'x' });
    l.g('checkout', '-q', '-b', 'other'); write(l.dir, AGREEMENT_FILE, 'Teslim: dal\n'); l.g('commit', '-qam', 'no'); l.g('push', '-q', 'origin', 'other:main'); l.g('checkout', '-q', 'main');
    assert.match(l.go().notes[0], /agreement on origin/);
  });
});

test('deliver: a second push address, or a secret that only a merge brought, stops it', () => {
  lab('Teslim: gonder', (l) => {
    l.work({ 'new.txt': 'x' }); l.g('remote', 'set-url', '--push', 'origin', 'https://example.invalid/else.git');
    assert.match(l.go().notes[0], /pushed to another place/);
  });
  lab('Teslim: gonder', (l) => {
    l.work({ 'new.txt': 'x' });
    l.g('checkout', '-q', '-b', 'side', 'main'); write(l.dir, 'side.txt', 's'); l.g('add', '-A'); l.g('commit', '-q', '-m', 'side');
    l.g('checkout', '-q', 'proofmill/task-1'); l.g('merge', '-q', '--no-commit', 'side'); write(l.dir, 'key.txt', `AKIA${'Q7'.repeat(8)}\n`); l.g('add', '-A'); l.g('commit', '-q', '-m', 'join');
    l.g('rm', '-q', 'key.txt'); l.g('commit', '-q', '-m', 'gone');
    l.store.markVerified('task', 1, l.g('rev-parse', 'HEAD').trim(), l.main, 'low'); l.g('checkout', '-q', 'main');
    assert.match(l.go().notes[0], /looks like it holds a secret/);
  });
});
