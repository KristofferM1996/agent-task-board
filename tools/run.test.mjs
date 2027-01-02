// The unattended mode, with pretend agents that read the prompt and do what it says.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { board, cli } from './test-board.mjs';

function runner(t, script) {
  const b = board(t, { repo: true });
  b.write('.git/info/exclude', 'bin/\ntools/\n*.log\n');
  b.write('tools/work.mjs', fs.readFileSync(cli, 'utf8'));
  // `tell` runs a command from the prompt, exactly as it is written there.
  b.write('bin/agent.cjs', `const { execSync, spawn } = require('node:child_process'), fs = require('node:fs');
const prompt = process.argv.includes('--mode') ? process.argv.at(-1) : fs.readFileSync(0, 'utf8');
const id = prompt.match(/tasks\\/doing\\/(\\d{3})/)[1], me = prompt.match(/as "(.*?)"/)[1];
const command = text => execSync(text, { stdio: 'inherit' }), tell = name => command(prompt.match(new RegExp('\`(node tools/work.mjs ' + name + ' .*?)\`'))[1]);
${script}`);
  for (const name of ['claude', 'codex', 'agy']) {
    b.write(`bin/${name}`, '#!/bin/sh\nexec node "$(dirname "$0")/agent.cjs" "$@"\n');
    b.write(`bin/${name}.cmd`, '@node "%~dp0agent.cjs" %*\r\n');
  }
  return b;
}
const DONE = "fs.mkdirSync('v/' + id, { recursive: true }); fs.writeFileSync('v/' + id + '/a.txt', 'x'); tell('done');";
const go = (b, agent = 'codex', ...more) => b.go('run', '--agent', agent, ...more);

test('every agent can follow the prompt, also when it is a .cmd file on Windows', async t => {
  await Promise.all(['claude', 'codex', 'agy'].map(async agent => {
    const b = runner(t, DONE); await b.go('add', 'one', '--area', 'v/001');
    const r = await go(b, agent);
    assert.ok(r.ok, r.out); assert.equal(b.files('done').length, 1); assert.match(b.text('done'), new RegExp(`${agent}:\\*\\* what you did and how`)); assert.doesNotMatch(r.out, /DEP0190/);
  }));
});

test('a run finishes tasks and commits each of them', async t => {
  const b = runner(t, DONE);
  for (const id of ['001', '002']) await b.go('add', id, '--area', `v/${id}`);
  const r = await go(b);
  assert.ok(r.ok, r.out); assert.match(r.out, /No more tasks/); assert.equal(b.files('done').length, 2);
  assert.equal(b.git('log', '--format=%s').trim(), '002: 002\n001: 001'); assert.equal(b.git('status', '--porcelain').trim(), '');
});

test('the folder stays closed until the runner has committed', async t => {
  const b = runner(t, `${DONE} command('node tools/work.mjs next --agent claude');`);
  await b.go('add', 'one', '--area', 'v/001'); await b.go('add', 'two', '--area', 'v/001', '--for', 'claude');
  const r = await go(b);
  assert.ok(r.ok, r.out); assert.match(r.out, /No task is available/); assert.equal(b.files('todo').length, 1); assert.equal(b.files('done').length, 1);
});

test('a run stops when the agent gives up, and parks the task the second time', async t => {
  for (const script of ["command('node tools/work.mjs release ' + id + ' --agent ' + me);", 'process.exit(3);']) {
    const b = runner(t, script); await b.go('add', 'one', '--area', 'v/a');
    const first = await go(b);
    assert.ok(!first.ok); assert.equal(first.out.match(/codex starts/g).length, 1); assert.match(b.text('todo'), /attempts: 1/);
    assert.ok(!(await go(b)).ok); assert.match(b.text('blocked'), /NEEDS OWNER: codex stopped 2 times/);
  }
});

test('a run goes on after a question', async t => {
  const b = runner(t, `if (id === '001') { fs.mkdirSync('v/001', { recursive: true }); fs.writeFileSync('v/001/a.txt', 'half'); tell('block'); } else { ${DONE} }`);
  for (const id of ['001', '002']) await b.go('add', id, '--area', `v/${id}`);
  const r = await go(b);
  assert.ok(r.ok, r.out); assert.equal(b.files('blocked').length, 1); assert.equal(b.files('done').length, 1);
  // The unfinished work has not been checked, so it is not committed, and its folder stays closed.
  assert.equal(b.git('ls-files', 'v').trim(), 'v/002/a.txt'); await b.go('add', 'three', '--area', 'v/001');
  assert.match((await b.go('next', '--agent', 'claude')).out, /No task/);
});

test('finished work that cannot be committed goes to the owner', async t => {
  const b = runner(t, DONE); await b.go('add', 'one', '--area', 'v/001');
  b.write('.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n');
  const r = await go(b);
  assert.ok(!r.ok); assert.match(b.text('blocked'), /could not be committed/); assert.doesNotMatch(b.text('blocked'), /ready/);
});

// The agent starts a program of its own that writes to a file all the time.
const BUSY = "spawn(process.execPath, ['-e', 'setInterval(() => require(\"fs\").appendFileSync(\"alive.log\", \"x\"), 50)'], { stdio: 'ignore' }); setInterval(() => {}, 1000);";
const size = b => fs.statSync(path.join(b.root, 'alive.log')).size;
async function stopped(b) { await new Promise(r => setTimeout(r, 300)); const before = size(b); await new Promise(r => setTimeout(r, 500)); assert.equal(size(b), before, 'a program is still running'); }

test('a time limit stops the agent and everything it has started', async t => {
  const b = runner(t, BUSY); await b.go('add', 'one', '--area', 'v/a');
  const r = await go(b, 'codex', '--minutes', '0.05');
  assert.ok(!r.ok); assert.match(r.out, /stopped after 0.05 minutes/); assert.match(b.text('todo'), /attempts: 1/);
  await stopped(b);
});

test('Ctrl+C stops the agent and gives the task back', { skip: process.platform === 'win32' && 'a test cannot send Ctrl+C on Windows' }, async t => {
  const b = runner(t, BUSY); await b.go('add', 'one', '--area', 'v/a');
  const p = spawn(process.execPath, [cli, 'run', '--agent', 'codex'], { env: b.env, stdio: 'ignore' });
  while (!fs.existsSync(path.join(b.root, 'alive.log'))) await new Promise(r => setTimeout(r, 50));
  p.kill('SIGINT'); await new Promise(r => p.on('exit', r));
  assert.match(b.text('todo'), /attempts: 0[\s\S]*stopped by the owner/); await stopped(b);
});

test('status tells when a run has died', async t => {
  const b = runner(t, ''); await b.go('add', 'one', '--area', 'v/a'); await b.go('next', '--agent', 'codex');
  b.edit('doing', x => x.replace('claim:', 'runner: yes\nclaim:'));
  assert.doesNotMatch((await b.go('status')).out, /has stopped/);
  const old = new Date(Date.now() - 300_000), file = path.join(b.root, 'tasks/doing', b.files('doing')[0]); fs.utimesSync(file, old, old);
  assert.match((await b.go('status')).out, /its run has stopped: node tools\/work.mjs release 001 --agent owner/);
});
