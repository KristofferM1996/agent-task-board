import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Simulation, overlap } from '../site/sim.js';
import browserFs from '../site/node/fs.js';
import { overlaps } from './work.mjs';
import { folder } from './test-board.mjs';

const tools = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(tools, 'work.mjs');

// The real program, in a real folder.
function node(t) {
  const root = folder(t), env = { ...process.env, WORK_ROOT: root, WORK_RUNNER: '' };
  return {
    write(file, text) { const p = path.join(root, file); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); },
    remove: file => fs.rmSync(path.join(root, file)),
    command: (...a) => new Promise(r => execFile(process.execPath, [cli, ...a], { env }, (e, out, err) => r({ ok: !e, out: (out + err).trim() }))),
    files: () => fs.readdirSync(path.join(root, 'tasks/done')).map(f => fs.readFileSync(path.join(root, 'tasks/done', f), 'utf8')),
  };
}
// The same program with the stand-ins that the web page uses.
function browser(t) {
  const copies = folder(t);
  const source = fs.readFileSync(cli, 'utf8').replace(/'node:(\w+)'/g, (_, name) => `'${pathToFileURL(path.join(tools, `../site/node/${name}.js`))}'`)
    .replace("import fs from", "const process = globalThis.demoProcess, console = globalThis.demoConsole;\nimport fs from");
  browserFs.clear(); browserFs.mkdirSync('/project/tools', { recursive: true });
  let n = 0;
  return {
    write(file, text) { const p = `/project/${file}`; browserFs.mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }); browserFs.writeFileSync(p, text); },
    remove: file => browserFs.rmSync(`/project/${file}`),
    async command(...args) {
      const out = [], file = path.join(copies, `${++n}.mjs`);
      globalThis.demoProcess = { argv: ['node', '/project/tools/work.mjs', ...args], env: { WORK_ROOT: '/project' }, pid: 1, exitCode: 0 };
      globalThis.demoConsole = { log: t => out.push(t), error: t => out.push(t) };
      fs.writeFileSync(file, source); await import(pathToFileURL(file));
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
  return { log, events, files: io.files().map(t => t.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?Z/g, 'TIME').replace(/^spent: .*\n/m, '')) };
}

test('the web page gives the same answers as the program in a terminal', async t => {
  const real = await play(node(t)), page = await play(browser(t));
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
  for (const [a, b] of [['app', 'app/board'], ['app', 'apple'], ['docs', 'docs'], ['app/clock', 'app/board'], ['.', 'app'], ['App', 'app/board']]) assert.equal(overlap(a, b), overlaps(a, b));
});

function server(t, port) {
  const p = spawn(process.execPath, [path.join(tools, 'demo.mjs')], { env: { ...process.env, PORT: String(port) } });
  t.after(() => p.kill());
  return new Promise(done => { for (const s of [p.stdout, p.stderr]) s.once('data', text => done(String(text).trim())); });
}
test('the local page server handles wrong addresses and a busy port', async t => {
  const url = await server(t, 0), port = new URL(url).port;
  const status = address => new Promise((done, failed) => http.get({ host: '127.0.0.1', port, path: address }, r => { r.resume(); done([r.statusCode, r.headers['content-type']]); }).on('error', failed));
  for (const [address, code] of [['/', 200], ['/work.mjs', 200], ['/none', 404], ['/a%2fb', 404], ['/%E0%A4%A', 400], ['//', 400], ['/..%2f..%2fREADME.md', 400], ['/..%5cREADME.md', process.platform === 'win32' ? 400 : 404], ['/', 200]]) assert.equal((await status(address))[0], code, address);
  assert.equal((await status('/'))[1], 'text/html; charset=utf-8');
  assert.match(await server(t, port), /is in use/);
});
