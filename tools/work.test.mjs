import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { area, overlaps } from './work.mjs';
import { board, cli } from './test-board.mjs';

test('areas stay inside the project and overlap by folder, not by name prefix', () => {
  assert.equal(area('ventures\\x\\'), 'ventures/x');
  for (const bad of ['../x', '/etc', 'C:/x', '', 'a/../../b']) assert.throws(() => area(bad));
  assert.ok(overlaps('ventures/a', 'ventures/a/src') && overlaps('.', 'x'));
  assert.ok(!overlaps('ventures/a', 'ventures/ab'));
  assert.ok(overlaps('src/Import', 'src/import/columns'), 'the same folder on Windows');
});

test('agents racing for tasks get one each, and never the same one', async () => {
  const b = board();
  for (let i = 0; i < 5; i++) await b.go('add', `task ${i}`, '--area', `v/${i}`);
  const got = (await Promise.all(Array.from({ length: 10 }, (_, i) => b.go('next', '--agent', ['claude', 'codex', 'agy'][i % 3])))).map(r => r.out);
  const claimed = got.filter(o => o.includes('->')).map(o => o.slice(0, 3));
  assert.equal(claimed.length, 3); assert.equal(new Set(claimed).size, 3);
  assert.equal(b.files('todo').length, 2);
  assert.match((await b.go('next', '--agent', 'claude')).out, /claude already has task/);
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
  assert.match((await b.go('next', '--agent', 'agy')).out, /No task/);
  assert.match((await b.go('next', '--agent', 'agy', '--id', '3')).out, /reserved for codex/);
  assert.match((await b.go('next', '--agent', 'codex')).out, /^003/);
});

test('block and answer keep the conversation in the task file', async () => {
  const b = board();
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'agy');
  await b.go('block', '1', 'Which name?', '--agent', 'agy');
  assert.match((await b.go('status')).out, /NEEDS YOU[\s\S]*Which name\?[\s\S]*node tools\/work.mjs answer 001/);
  await b.go('answer', '1', 'Call it Bob');
  const text = fs.readFileSync(path.join(b.root, 'tasks/todo', b.files('todo')[0]), 'utf8');
  assert.match(text, /Which name\?[\s\S]*Call it Bob/);
});

test('a task given back while its checks run is not closed', async () => {
  const b = board();
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
  b.check('v/a', `node "${cli}" release 1 --agent claude`);
  const late = await b.go('done', '1', 'x', '--agent', 'claude');
  assert.ok(!late.ok); assert.match(late.out, /No task 001 in doing/);
  assert.equal(b.files('todo').length, 1); assert.equal(b.files('doing').length + b.files('done').length, 0);
});

test('a task claimed anew while its checks run is not closed', async () => {
  for (const next of ['codex', 'claude']) {
    const b = board();
    await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
    b.check('v/a', `node "${cli}" release 1 --agent claude && node "${cli}" next --agent ${next}`);
    assert.match((await b.go('done', '1', 'x', '--agent', 'claude')).out, /belongs to codex|claimed again/);
    assert.equal(b.files('doing').length, 1);
  }
});

test('only the agent with the task, or the owner, can change it', async () => {
  const b = board();
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
  for (const args of [['done', '1', 'x'], ['block', '1', 'x'], ['release', '1']]) {
    assert.match((await b.go(...args)).out, /Say who you are/);
    assert.match((await b.go(...args, '--agent', 'codex')).out, /belongs to claude/);
  }
  assert.ok((await b.go('release', '1', '--agent', 'owner')).ok);
});

test('the closest check script is used, and long output is fine', async () => {
  const b = board();
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
  b.write('v/a/package.json', '{"scripts":{"test":"x"}}');
  b.check('.', 'node -e "process.exit(1)"');
  assert.match((await b.go('done', '1', 'x', '--agent', 'claude')).out, /Checks failed in \./);
  b.write('long.js', "for (let i = 0; i < 30000; i++) console.log('x'.repeat(60));");
  b.check('.', 'node long.js');
  assert.match((await b.go('done', '1', 'x', '--agent', 'claude')).out, /checks passed in \./);
  await b.go('add', 'two', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
  fs.rmSync(path.join(b.root, 'package.json'));
  assert.match((await b.go('done', '2', 'x', '--agent', 'claude')).out, /nothing was checked/);
});

test('a task file with a mistake is shown, and does not stop the board', async () => {
  const b = board();
  await b.go('add', 'one', '--area', 'v/a');
  b.write('tasks/todo/002-mine.md', '# My task\n'); b.write('tasks/todo/003-mine.md', '---\ntitle: Mine\n---\n'); b.write('tasks/todo/mine.md', '');
  const { ok, out } = await b.go('status');
  assert.ok(ok); assert.match(out, /002-mine.md: the header[\s\S]*003-mine.md: the header has no area[\s\S]*mine.md: the name/);
  assert.match((await b.go('next', '--agent', 'claude')).out, /^001/);
  // A task in progress that cannot be read may use any folder, so nothing is handed out.
  b.write('tasks/doing/004-mine.md', '# My task\n');
  assert.match((await b.go('next', '--agent', 'codex')).out, /Cannot read tasks\/doing\/004/);
});

test('wrong options and too many tasks are refused', async () => {
  const b = board();
  for (const [args, message] of [
    [['add', 'x', '--area', 'a', '--priorty', '1'], /no option --priorty/], [['add', 'x', '--area', 'a', '--priority', 'high'], /from 1 to 3/],
    [['add', 'x', '--area', '--for', 'codex'], /--area needs a value/], [['add', 'x'], /--area <path>/], [['add', 'two', 'words', '--area', 'a'], /quotes/],
    [['run', '--agent', 'claude', '--max', '0'], /--max must be/], [['answer', 'x', 'y'], /number of the task/],
  ]) { const r = await b.go(...args); assert.ok(!r.ok); assert.match(r.out, message); }
  assert.equal(b.files('todo').length, 0);
  await b.go('add', 'x', '--area', 'a', '--goal=--fast works');
  assert.match(b.text('todo'), /--fast works/);
  b.write('tasks/done/999-x.md', '---\ntitle: x\narea: a\n---\n');
  assert.match((await b.go('add', 'x', '--area', 'a')).out, /board is full/);
});

// A lock that looks a minute old, held by the process with this number.
function lock(b, pid) {
  const folder = path.join(b.root, 'tasks/.lock'), old = new Date(Date.now() - 60_000);
  fs.mkdirSync(path.join(folder, String(pid)), { recursive: true }); fs.utimesSync(folder, old, old);
  return folder;
}
test('an old lock is kept while its process is running', async () => {
  const b = board(); await b.go('status');
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']), folder = lock(b, other.pid);
  let answered = false;
  const waiting = b.go('status').then(r => { answered = true; return r; });
  await new Promise(r => setTimeout(r, 1500));
  other.kill();
  assert.equal(answered, false); assert.ok(fs.existsSync(path.join(folder, String(other.pid))));
  assert.ok((await waiting).ok, 'the lock is taken over when the process is gone');
});
test('many processes that find an abandoned lock still take turns', async () => {
  const b = board(); await b.go('status');
  lock(b, spawnSync(process.execPath, ['-e', '']).pid);
  const added = await Promise.all(Array.from({ length: 8 }, (_, i) => b.go('add', `t${i}`, '--area', `v/${i}`)));
  assert.ok(added.every(r => r.ok)); assert.equal(new Set(b.files('todo').map(f => f.slice(0, 3))).size, 8);
});
