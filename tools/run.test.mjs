// The unattended mode, with a pretend "codex" that only runs the script it is given.
import test from 'node:test';
import assert from 'node:assert/strict';
import { board } from './test-board.mjs';

function runner(script) {
  const b = board({ repo: true });
  b.write('.git/info/exclude', 'bin/\n');
  b.write('bin/agent.cjs', `const { execFileSync } = require('node:child_process'), fs = require('node:fs');
const id = fs.readFileSync(0, 'utf8').match(/tasks\\/doing\\/(\\d{3})/)[1];
const board = (...a) => execFileSync(process.execPath, [process.env.WORK_CLI, ...a], { stdio: 'inherit' });
${script}`);
  b.write('bin/codex', '#!/bin/sh\nexec node "$(dirname "$0")/agent.cjs"\n');
  b.write('bin/codex.cmd', '@node "%~dp0agent.cjs"\r\n');
  return b;
}
const DONE = "fs.mkdirSync('v/' + id, { recursive: true }); fs.writeFileSync('v/' + id + '/a.txt', 'x'); board('done', id, 'made it', '--agent', 'codex');";
const go = b => b.go('run', '--agent', 'codex');

test('a run finishes tasks and commits each of them', async () => {
  const b = runner(DONE);
  for (const id of ['001', '002']) await b.go('add', id, '--area', `v/${id}`);
  const r = await go(b);
  assert.ok(r.ok, r.out); assert.match(r.out, /No more tasks/); assert.equal(b.files('done').length, 2);
  assert.equal(b.git('log', '--format=%s').trim(), '002: 002\n001: 001'); assert.equal(b.git('status', '--porcelain').trim(), '');
});

test('the folder stays closed until the runner has committed', async () => {
  const b = runner(`${DONE} board('next', '--agent', 'claude');`);
  await b.go('add', 'one', '--area', 'v/001'); await b.go('add', 'two', '--area', 'v/001', '--for', 'claude');
  const r = await go(b);
  assert.ok(r.ok, r.out); assert.match(r.out, /No task is available/); assert.equal(b.files('todo').length, 1); assert.equal(b.files('done').length, 1);
});

test('a run stops when the agent gives up, and parks the task the second time', async () => {
  for (const script of ["board('release', id, 'too hard', '--agent', 'codex');", 'process.exit(3);']) {
    const b = runner(script); await b.go('add', 'one', '--area', 'v/a');
    const first = await go(b);
    assert.ok(!first.ok); assert.equal(first.out.match(/codex starts/g).length, 1); assert.match(b.text('todo'), /attempts: 1/);
    assert.ok(!(await go(b)).ok); assert.match(b.text('blocked'), /NEEDS OWNER: codex stopped 2 times/);
  }
});

test('a run goes on after a question', async () => {
  const b = runner(`if (id === '001') board('block', id, 'Which name?', '--agent', 'codex'); else { ${DONE} }`);
  for (const id of ['001', '002']) await b.go('add', id, '--area', `v/${id}`);
  const r = await go(b);
  assert.ok(r.ok, r.out); assert.equal(b.files('blocked').length, 1); assert.equal(b.files('done').length, 1);
});

test('finished work that cannot be committed goes to the owner', async () => {
  const b = runner(DONE); await b.go('add', 'one', '--area', 'v/001');
  b.write('.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n');
  const r = await go(b);
  assert.ok(!r.ok); assert.match(b.text('blocked'), /could not be committed/); assert.doesNotMatch(b.text('blocked'), /ready/);
});
