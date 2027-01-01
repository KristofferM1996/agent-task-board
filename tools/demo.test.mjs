import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Simulation, overlap } from '../site/sim.js';
import browserFs from '../site/node/fs.js';
import { overlaps } from './work.mjs';

const tools = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(tools, 'work.mjs');

// The real program, in a real folder.
function node() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-')), env = { ...process.env, WORK_ROOT: root, WORK_RUNNER: '' };
  return {
    write(file, text) { const p = path.join(root, file); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); },
    remove: file => fs.rmSync(path.join(root, file)),
    command: (...a) => new Promise(r => execFile(process.execPath, [cli, ...a], { env }, (e, out, err) => r({ ok: !e, out: (out + err).trim() }))),
    files: () => fs.readdirSync(path.join(root, 'tasks/done')).map(f => fs.readFileSync(path.join(root, 'tasks/done', f), 'utf8')),
  };
}
// The same program with the stand-ins that the web page uses.
function browser() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-'));
  const source = fs.readFileSync(cli, 'utf8').replace(/'node:(\w+)'/g, (_, name) => `'${pathToFileURL(path.join(tools, `../site/node/${name}.js`))}'`)
    .replace("import fs from", "const process = globalThis.demoProcess, console = globalThis.demoConsole;\nimport fs from");
  browserFs.clear(); browserFs.mkdirSync('/project/tools', { recursive: true });
  let n = 0;
  return {
    write(file, text) { const p = `/project/${file}`; browserFs.mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }); browserFs.writeFileSync(p, text); },
    remove: file => browserFs.rmSync(`/project/${file}`),
    async command(...args) {
      const out = [], file = path.join(folder, `${++n}.mjs`);
      globalThis.demoProcess = { argv: ['node', '/project/tools/work.mjs', ...args], env: { WORK_ROOT: '/project' }, exitCode: 0 };
      globalThis.demoConsole = { log: t => out.push(t), error: t => out.push(t) };
      fs.writeFileSync(file, source); await import(pathToFileURL(file)); await null;
      return { ok: !globalThis.demoProcess.exitCode, out: out.join('\n').trim() };
    },
    files: () => browserFs.readdirSync('/project/tasks/done').map(f => browserFs.readFileSync(`/project/tasks/done/${f}`)),
  };
}
async function play(io) {
  const log = [], events = [];
  const sim = new Simulation({ ...io, command: async (...a) => { const r = await io.command(...a); log.push([a.join(' '), r.ok, r.out.split('\n')[0].replaceAll('\\', '/')]); return r; } });
  await sim.setup();
  for (let e; (e = await sim.step() ?? (sim.question && await sim.answer('English, please.')));) {
    events.push(e.type);
    const busy = sim.busy();
    for (const a of busy) for (const b of busy) assert.ok(a === b || !overlaps(a.task.area, b.task.area), `${a.task.area} and ${b.task.area}`);
  }
  assert.ok(sim.finished); assert.equal(sim.collisions + sim.twice, 0);
  return { log, events, files: io.files().map(t => t.replace(/\d{4}-\d\d-\d\dT\d\d:\d\dZ/g, 'TIME')) };
}

test('the web page gives the same answers as the program in a terminal', async () => {
  const real = await play(node()), page = await play(browser());
  assert.deepEqual(page, real);
  for (const type of ['failed', 'question', 'answer', 'none']) assert.ok(real.events.includes(type), type);
});

test('without the board every task is still done, and collisions are counted', async () => {
  let collisions = 0;
  for (let seed = 1; seed <= 50; seed++) {
    let x = seed * 7919;
    const sim = new Simulation({}, { board: false, random: () => (x = (x * 48271) % 2147483647) / 2147483647 });
    await sim.setup(); while (await sim.step());
    assert.ok(sim.finished); collisions += sim.collisions;
  }
  assert.ok(collisions > 50);
});

test('the page and the board agree on which folders overlap', () => {
  for (const [a, b] of [['app', 'app/board'], ['app', 'apple'], ['docs', 'docs'], ['app/clock', 'app/board']]) assert.equal(overlap(a, b), overlaps(a, b));
});
