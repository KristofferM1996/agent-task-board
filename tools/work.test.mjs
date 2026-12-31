import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { area, overlaps } from './work.mjs';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'work.mjs');
function board() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-'));
  const env = { ...process.env, WORK_ROOT: root, WORK_RUNNER: '' };
  const go = (...a) => new Promise(r => execFile(process.execPath, [cli, ...a], { env }, (e, out, err) => r({ ok: !e, out: out + err })));
  return { root, go, files: s => fs.readdirSync(path.join(root, 'tasks', s)) };
}

test('areas stay inside the project and overlap by folder, not by name prefix', () => {
  assert.equal(area('ventures\\x\\'), 'ventures/x');
  for (const bad of ['../x', '/etc', 'C:/x', '', 'a/../../b']) assert.throws(() => area(bad));
  assert.ok(overlaps('ventures/a', 'ventures/a/src') && overlaps('.', 'x'));
  assert.ok(!overlaps('ventures/a', 'ventures/ab'));
});

test('agents racing for tasks never get the same one', async () => {
  const b = board();
  for (let i = 0; i < 4; i++) await b.go('add', `task ${i}`, '--area', `v/${i}`);
  const got = (await Promise.all(Array.from({ length: 10 }, (_, i) => b.go('next', '--agent', ['claude', 'codex', 'agy'][i % 3])))).map(r => r.out);
  const claimed = got.filter(o => o.includes('->')).map(o => o.slice(0, 3));
  assert.equal(claimed.length, 4); assert.equal(new Set(claimed).size, 4);
  assert.equal(b.files('todo').length, 0);
});

test('parallel adds get unique ids', async () => {
  const b = board();
  await Promise.all(Array.from({ length: 8 }, (_, i) => b.go('add', `t${i}`, '--area', `v/${i}`)));
  assert.equal(new Set(b.files('todo').map(f => f.slice(0, 3))).size, 8);
});

test('a busy area is not handed out, and --for is respected', async () => {
  const b = board();
  await b.go('add', 'one', '--area', 'v/a'); await b.go('add', 'two', '--area', 'v/a/src'); await b.go('add', 'three', '--area', 'v/b', '--for', 'codex');
  assert.match((await b.go('next', '--agent', 'claude')).out, /^001/);
  assert.match((await b.go('next', '--agent', 'claude')).out, /No task/);
  assert.match((await b.go('next', '--agent', 'codex')).out, /^003/);
});

test('block and answer keep the conversation in the task file', async () => {
  const b = board();
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'agy');
  await b.go('block', '1', 'Which name?');
  assert.match((await b.go('status')).out, /NEEDS YOU[\s\S]*Which name\?/);
  await b.go('answer', '1', 'Call it Bob');
  const text = fs.readFileSync(path.join(b.root, 'tasks/todo', b.files('todo')[0]), 'utf8');
  assert.match(text, /Which name\?[\s\S]*Call it Bob/);
});

test('done refuses while checks fail, then commits only its own area', async () => {
  const b = board(), git = (...a) => execFileSync('git', a, { cwd: b.root, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@example.com');
  fs.mkdirSync(path.join(b.root, 'v/a'), { recursive: true }); fs.mkdirSync(path.join(b.root, 'v/b'));
  const pkg = code => fs.writeFileSync(path.join(b.root, 'v/a/package.json'), JSON.stringify({ scripts: { check: `node -e "process.exit(${code})"` } }));
  fs.writeFileSync(path.join(b.root, 'v/b/unfinished.txt'), 'other agent');
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
  pkg(1);
  const bad = await b.go('done', '1', 'x'); assert.ok(!bad.ok); assert.match(bad.out, /Checks failed/); assert.equal(b.files('doing').length, 1);
  pkg(0);
  assert.match((await b.go('done', '1', 'x')).out, /committed/);
  const files = git('show', '--name-only', '--format=', 'HEAD');
  assert.match(files, /v\/a\/package.json/); assert.doesNotMatch(files, /unfinished/);
});

test('a task given back while its checks run is not closed', async () => {
  const b = board();
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
  fs.mkdirSync(path.join(b.root, 'v/a'), { recursive: true });
  fs.writeFileSync(path.join(b.root, 'v/a/package.json'), JSON.stringify({ scripts: { check: `node "${cli}" release 1` } }));
  const late = await b.go('done', '1', 'x');
  assert.ok(!late.ok); assert.match(late.out, /No task 001 in doing/);
  assert.equal(b.files('todo').length, 1); assert.equal(b.files('doing').length + b.files('done').length, 0);
});

test('agents finishing at the same moment all get their commit', async () => {
  const b = board(), git = (...a) => execFileSync('git', a, { cwd: b.root, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@example.com');
  for (let i = 1; i <= 5; i++) {
    fs.mkdirSync(path.join(b.root, `v/${i}`), { recursive: true }); fs.writeFileSync(path.join(b.root, `v/${i}/a.txt`), 'x');
    await b.go('add', `t${i}`, '--area', `v/${i}`); await b.go('next', '--agent', 'claude');
  }
  // The status calls read the board while the others write to it.
  const out = await Promise.all([1, 2, 3, 4, 5].flatMap(i => [b.go('done', String(i), 'x'), b.go('status')]));
  assert.ok(out.every(r => r.ok), out.map(r => r.out).join());
  assert.equal(git('ls-files', 'v').trim().split('\n').length, 5);
  assert.equal(git('status', '--porcelain').trim(), '');
});
