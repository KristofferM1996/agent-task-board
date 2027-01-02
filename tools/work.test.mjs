import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { area, overlaps } from './work.mjs';
import { board, cli } from './test-board.mjs';

test('areas stay inside the project and overlap by folder, not by name prefix', () => {
  assert.equal(area('ventures\\x\\'), 'ventures/x'); assert.equal(area('..config'), '..config');
  for (const bad of ['../x', '/etc', 'C:/x', '', 'a/../../b', '..', '/', '\\', '///', '   ', 'tasks', 'Tasks/todo', '.git', 'x/.git/y']) assert.throws(() => area(bad));
  assert.ok(overlaps('ventures/a', 'ventures/a/src') && overlaps('.', 'x'));
  assert.ok(!overlaps('ventures/a', 'ventures/ab'));
  assert.ok(overlaps('src/Import', 'src/import/columns'), 'the same folder on Windows');
});

test('agents racing for tasks get one each, and never the same one', async t => {
  const b = board(t);
  for (let i = 0; i < 5; i++) await b.go('add', `task ${i}`, '--area', `v/${i}`);
  const got = (await Promise.all(Array.from({ length: 10 }, (_, i) => b.go('next', '--agent', ['claude', 'codex', 'agy'][i % 3])))).map(r => r.out);
  const claimed = got.filter(o => o.includes('->')).map(o => o.slice(0, 3));
  assert.equal(claimed.length, 3); assert.equal(new Set(claimed).size, 3);
  assert.equal(b.files('todo').length, 2);
  assert.match((await b.go('next', '--agent', 'claude')).out, /claude already has task/);
});

test('parallel adds get unique ids', async t => {
  const b = board(t);
  await Promise.all(Array.from({ length: 8 }, (_, i) => b.go('add', `t${i}`, '--area', `v/${i}`)));
  assert.equal(new Set(b.files('todo').map(f => f.slice(0, 3))).size, 8);
});

test('a busy area is not handed out, and --for is respected', async t => {
  const b = board(t);
  await b.go('add', 'one', '--area', 'v/a'); await b.go('add', 'two', '--area', 'v/a/src'); await b.go('add', 'three', '--area', 'v/b', '--for', 'codex');
  assert.match((await b.go('next', '--agent', 'claude')).out, /^001/);
  assert.match((await b.go('next', '--agent', 'agy')).out, /No task/);
  assert.match((await b.go('next', '--agent', 'agy', '--id', '3')).out, /reserved for codex/);
  assert.match((await b.go('next', '--agent', 'codex')).out, /^003/);
});

test('block and answer keep the conversation in the task file', async t => {
  const b = board(t);
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'agy');
  await b.go('block', '1', 'Which name?', '--agent', 'agy');
  assert.match((await b.go('status')).out, /NEEDS YOU[\s\S]*Which name\?[\s\S]*node tools\/work.mjs answer 001/);
  await b.go('answer', '1', 'Call it Bob');
  const text = fs.readFileSync(path.join(b.root, 'tasks/todo', b.files('todo')[0]), 'utf8');
  assert.match(text, /Which name\?[\s\S]*Call it Bob/);
});

test('a task given back while its checks run is not closed', async t => {
  const b = board(t);
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
  b.check('v/a', `node "${cli}" release 1 --agent claude`);
  const late = await b.go('done', '1', 'x', '--agent', 'claude');
  assert.ok(!late.ok); assert.match(late.out, /No task 001 in doing/);
  assert.equal(b.files('todo').length, 1); assert.equal(b.files('doing').length + b.files('done').length, 0);
});

test('a task claimed anew while its checks run is not closed', async t => {
  for (const [away, next] of [['release 1 --agent claude', 'codex'], ['release 1 --agent claude', 'claude'], ['block 1 why --agent claude', 'claude']]) {
    const b = board(t);
    await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
    const again = away.startsWith('block') ? `node "${cli}" answer 1 yes && ` : '';
    b.check('v/a', `node "${cli}" ${away} && ${again}node "${cli}" next --agent ${next}`);
    assert.match((await b.go('done', '1', 'x', '--agent', 'claude')).out, /belongs to codex|claimed again/);
    assert.equal(b.files('doing').length, 1);
  }
});

test('only the agent with the task, or the owner, can change it', async t => {
  const b = board(t);
  await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'claude');
  for (const args of [['done', '1', 'x'], ['block', '1', 'x'], ['release', '1']]) {
    assert.match((await b.go(...args)).out, /Say who you are/);
    assert.match((await b.go(...args, '--agent', 'codex')).out, /belongs to claude/);
  }
  assert.ok((await b.go('release', '1', '--agent', 'owner')).ok);
});

test('the closest check script is used, and long output is fine', async t => {
  const b = board(t);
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

test('a task file with a mistake is shown, and does not stop the board', async t => {
  const b = board(t);
  await b.go('add', 'one', '--area', 'v/a');
  b.write('tasks/todo/002-mine.md', '# My task\n'); b.write('tasks/todo/003-mine.md', '---\ntitle: Mine\n---\n'); b.write('tasks/todo/mine.md', '');
  const { ok, out } = await b.go('status');
  assert.ok(ok); assert.match(out, /002-mine.md: the header[\s\S]*003-mine.md: the header has no area[\s\S]*mine.md: the name/);
  assert.match((await b.go('next', '--agent', 'claude')).out, /^001/);
  // A task in progress that cannot be read may use any folder, so nothing is handed out.
  b.write('tasks/doing/004-mine.md', '# My task\n');
  assert.match((await b.go('next', '--agent', 'codex')).out, /Cannot read tasks\/doing\/004/);
});

test('wrong options and too many tasks are refused', async t => {
  const b = board(t);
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
test('an old lock is kept while its process is running', async t => {
  const b = board(t); await b.go('status');
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']), folder = lock(b, other.pid);
  let answered = false;
  const waiting = b.go('status').then(r => { answered = true; return r; });
  await new Promise(r => setTimeout(r, 1500));
  other.kill();
  assert.equal(answered, false); assert.ok(fs.existsSync(path.join(folder, String(other.pid))));
  assert.ok((await waiting).ok, 'the lock is taken over when the process is gone');
});
test('many processes that find an abandoned lock still take turns', async t => {
  const b = board(t); await b.go('status');
  lock(b, spawnSync(process.execPath, ['-e', '']).pid);
  const added = await Promise.all(Array.from({ length: 8 }, (_, i) => b.go('add', `t${i}`, '--area', `v/${i}`)));
  assert.ok(added.every(r => r.ok)); assert.equal(new Set(b.files('todo').map(f => f.slice(0, 3))).size, 8);
});

test('a cleanup that was interrupted does not lock the board', async t => {
  const b = board(t); await b.go('status');
  const dead = spawnSync(process.execPath, ['-e', '']).pid, guard = path.join(b.root, 'tasks/.lock-cleanup'), old = new Date(Date.now() - 60_000);
  lock(b, dead); b.write(`tasks/.lock/.DS_Store`, 'x'); fs.utimesSync(path.join(b.root, 'tasks/.lock'), old, old);
  fs.mkdirSync(guard); fs.utimesSync(guard, old, old);
  assert.ok((await b.go('status')).ok); assert.ok(!fs.existsSync(guard));
});

test('checks inside the area and above it are run, in any spelling', async t => {
  const b = board(t);
  b.check('app/clock', 'node -e "process.exit(1)"'); b.check('.', 'node -e "process.exit(0)"');
  await b.go('add', 'one', '--area', 'App'); await b.go('next', '--agent', 'claude');
  assert.match((await b.go('done', '1', 'x', '--agent', 'claude')).out, /Checks failed in app.clock/i);
  b.check('app/clock', 'node -e "process.exit(0)"');
  assert.match((await b.go('done', '1', 'x', '--agent', 'claude')).out, /checks passed in app.clock, \./i);
  await b.go('add', 'two', '--area', 'app/clock'); await b.go('next', '--agent', 'claude'); b.write('app/clock/package.json', '{');
  assert.match((await b.go('done', '2', 'x', '--agent', 'claude')).out, /Cannot read app.clock.package.json/);
});

test('tasks/config.json can name a check command and more agents', async t => {
  const b = board(t);
  b.write('tasks/config.json', JSON.stringify({ check: 'node own-check.js', agents: { 'claude-2': 'claude', aider: ['aider', '--message'] } }));
  await b.go('add', 'one', '--area', 'a', '--for', 'claude-2');
  assert.match((await b.go('next', '--agent', 'claude')).out, /No task/); assert.match((await b.go('next', '--agent', 'claude-2')).out, /^001/);
  assert.match((await b.go('done', '1', 'x', '--agent', 'claude-2')).out, /Checks failed/);
  b.write('own-check.js', ''); assert.match((await b.go('done', '1', 'x', '--agent', 'claude-2')).out, /checks passed/);
  for (const wrong of ['{', '{"chek":"x"}', '{"agents":{"owner":"claude"}}', '{"agents":{"x":"nobody"}}']) {
    b.write('tasks/config.json', wrong); assert.match((await b.go('status')).out, /Cannot use tasks\/config.json/);
  }
});

test('a task can wait for another one', async t => {
  const b = board(t);
  await b.go('add', 'one', '--area', 'a'); await b.go('add', 'two', '--area', 'b', '--after', '1', '--priority', '1');
  assert.match((await b.go('add', 'x', '--area', 'c', '--after', '9')).out, /No task 009/);
  assert.match((await b.go('status')).out, /two  \[b\], priority 1\n       waits for 001/);
  assert.match((await b.go('next', '--agent', 'codex', '--id', '2')).out, /waits for 001/);
  assert.match((await b.go('next', '--agent', 'claude')).out, /^001/); assert.match((await b.go('next', '--agent', 'codex')).out, /No task/);
  await b.go('done', '1', 'x', '--agent', 'claude');
  assert.match((await b.go('next', '--agent', 'codex')).out, /^002/);
});

test('status shows progress, attempts and the time each agent has used', async t => {
  const b = board(t);
  await b.go('add', 'one', '--area', 'a'); await b.go('add', 'two', '--area', 'b');
  const ago = m => b.edit('doing', x => x.replace(/since: .*/, `since: ${new Date(Date.now() - m * 60_000).toISOString()}`));
  await b.go('next', '--agent', 'claude'); ago(65); await b.go('release', '1', '--agent', 'claude');
  await b.go('next', '--agent', 'codex'); ago(10);
  assert.match((await b.go('status')).out, /tried 2 times by codex, 10 min[\s\S]*DONE: 0 of 2 \(0%\)\nTIME: claude 1h 5min, codex 10 min/);
  await b.go('done', '1', 'x', '--agent', 'codex');
  assert.match((await b.go('status')).out, /DONE: 1 of 2 \(50%\)\nTIME: claude 1h 5min, codex 10 min/);
});

test('edited and moved task files are handled', async t => {
  const b = board(t);
  await b.go('add', 'one', '--area', 'a');
  // Names that the program uses itself, and lines it does not know, stay in the file and change nothing.
  b.edit('todo', x => x.replace('---\n', '---\nstate: done\nfile: other.md\nbody: gone\nmine: kept\n'));
  assert.match((await b.go('next', '--agent', 'claude')).out, /doing\/001-one.md/); assert.match(b.text('doing'), /mine: kept[\s\S]*## Goal/);
  b.edit('doing', x => x.replace(/agent: .*\n/, '')); assert.match((await b.go('status')).out, /by nobody/);
  b.write('tasks/blocked/002-two.md', '---\narea: b\n---\nA long text\n'); b.write('tasks/blocked/003-three.md', '---\narea: c\n---\n**x:** NEEDS OWNER: First?\nSecond?\n\n**2027-01-01T00:00Z owner:** thinking\n');
  const { out } = await b.go('status');
  assert.match(out, /There is no question in tasks\/blocked\/002/); assert.doesNotMatch(out, /A long text|thinking/); assert.match(out, / {7}First\?\n {7}Second\?\n {7}reply/);
  b.write('tasks/todo/002-twin.md', '---\narea: d\n---\n');
  assert.match((await b.go('status')).out, /the number 002 is also used by/); assert.match((await b.go('next', '--agent', 'codex')).out, /No task/);
});

test('next --id says why a task cannot be claimed', async t => {
  const b = board(t);
  await b.go('add', 'one', '--area', 'a'); await b.go('add', 'two', '--area', 'a/b'); await b.go('next', '--agent', 'claude');
  for (const [id, why] of [['9', /No task 009/], ['1', /it is in "doing"/], ['2', /must wait, because 001 is in progress/]]) {
    const r = await b.go('next', '--agent', 'codex', '--id', id); assert.ok(!r.ok); assert.match(r.out, why);
  }
});

test('texts with hyphens, help and Norwegian letters', async t => {
  const b = board(t);
  assert.match((await b.go('add', '--area', 'a', '--', '--verbose flag')).out, /^001/); assert.match(b.text('todo'), /title: --verbose flag/);
  assert.match((await b.go('add', 'Oppdater søknad på ærlig André', '--area', 'a')).out, /002-oppdater-soknad-pa-aerlig-andre.md/);
  for (const help of ['--help', '-h']) assert.ok((await b.go(help)).ok);
  assert.ok(!(await b.go('unknown')).ok); assert.match((await b.go('add', 'x', '--area', 'a', '--for=')).out, /--for needs a value/);
});
