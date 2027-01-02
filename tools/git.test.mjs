import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { board } from './test-board.mjs';

const repo = o => board({ repo: true, ...o });

test('done refuses while checks fail, then commits only its own area', async () => {
  const b = repo();
  b.write('v/b/unfinished.txt', 'other agent');
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
  b.check('v/a', 'node -e "process.exit(1)"');
  const bad = await b.go('done', '1', 'x', '--agent', 'claude'); assert.ok(!bad.ok); assert.match(bad.out, /Checks failed/); assert.equal(b.files('doing').length, 1);
  b.check('v/a', 'node -e "process.exit(0)"');
  assert.match((await b.go('done', '1', 'x', '--agent', 'claude')).out, /committed/);
  const files = b.git('show', '--name-only', '--format=', 'HEAD');
  assert.match(files, /v\/a\/package.json/); assert.doesNotMatch(files, /unfinished/);
});

test('agents finishing at the same moment all get their commit', async () => {
  const b = repo(), agents = ['claude', 'codex', 'agy'];
  for (const a of agents) { b.write(`v/${a}/a.txt`, 'x'); await b.go('add', a, '--area', `v/${a}`); await b.go('next', '--agent', a); }
  // The status calls read the board while the others write to it.
  const out = await Promise.all(agents.flatMap((a, i) => [b.go('done', String(i + 1), 'x', '--agent', a), b.go('status'), b.go('status')]));
  assert.ok(out.every(r => r.ok), out.map(r => r.out).join());
  assert.equal(b.git('ls-files', 'v').trim().split('\n').length, 3);
  assert.equal(b.git('status', '--porcelain').trim(), '');
});

test('a task stays open when its commit fails, and can be tried again', async () => {
  const b = repo();
  b.write('.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n'); b.write('v/a/f.txt', 'x');
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
  const before = b.text('doing'), bad = await b.go('done', '1', 'x', '--agent', 'claude');
  assert.ok(!bad.ok); assert.match(bad.out, /commit failed/);
  assert.equal(b.text('doing'), before); assert.equal(b.files('done').length, 0); assert.equal(b.git('diff', '--cached', '--name-only'), '');
  fs.rmSync(path.join(b.root, '.git/hooks/pre-commit'));
  assert.match((await b.go('done', '1', 'x', '--agent', 'claude')).out, /committed/);
});

test('empty, ignored and deleted folders can be closed', async () => {
  const b = repo();
  b.write('.gitignore', 'out/\n'); b.write('out/a.txt', 'x'); b.write('old/a.txt', 'x'); b.git('add', '.'); b.git('commit', '-qm', 'start');
  fs.mkdirSync(path.join(b.root, 'empty')); b.git('rm', '-rq', 'old');
  for (const [i, area] of ['empty', 'out', 'old'].entries()) {
    await b.go('add', area, '--area', area); await b.go('next', '--agent', 'claude');
    const r = await b.go('done', String(i + 1), 'x', '--agent', 'claude');
    assert.ok(r.ok, r.out); assert.match(r.out, area === 'old' ? /committed \w+$/m : /with no changes in/);
  }
  assert.equal(b.git('status', '--porcelain').trim(), '');
});

test('a folder name in other letters, and a project inside a larger repository, are committed', async () => {
  const b = repo({ inside: 'apps/web' });
  b.write('src/Import/[id]/a.txt', 'x'); b.write('src/Import/i/b.txt', 'x');
  await b.go('add', 'one', '--area', 'src/import/[id]'); await b.go('next', '--agent', 'claude');
  assert.match((await b.go('done', '1', 'x', '--agent', 'claude')).out, /committed/);
  assert.equal(b.git('show', '--name-only', '--format=', 'HEAD').trim(), 'apps/web/src/Import/[id]/a.txt\napps/web/tasks/done/001-one.md');
});

test('the folder of a parked task stays closed while it has unfinished changes', async () => {
  const b = repo();
  await b.go('add', 'one', '--area', 'v/a'); await b.go('add', 'two', '--area', 'v/a');
  await b.go('next', '--agent', 'claude'); b.write('v/a/f.txt', 'half-finished'); await b.go('block', '1', 'Which name?', '--agent', 'claude');
  assert.match((await b.go('next', '--agent', 'codex')).out, /No task/);
  assert.match((await b.go('status')).out, /unfinished changes/);
  await b.go('answer', '1', 'Bob');
  assert.match((await b.go('next', '--agent', 'codex', '--id', '2')).out, /No task/);
  assert.match((await b.go('next', '--agent', 'codex')).out, /^001/);
  await b.go('release', '1', '--agent', 'codex'); fs.rmSync(path.join(b.root, 'v/a/f.txt'));
  assert.match((await b.go('next', '--agent', 'codex', '--id', '2')).out, /^002/);
});
