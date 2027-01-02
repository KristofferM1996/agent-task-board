#!/usr/bin/env node
// Shared task board for every agent (Claude Code, Codex, Antigravity). Run without arguments for help.
// A task is a markdown file. The folder it sits in is its state: tasks/todo, doing, blocked or done.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const ROOT = path.resolve(process.env.WORK_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const STATES = ['todo', 'doing', 'blocked', 'done'];
const MAX_ATTEMPTS = 2;
const dir = s => path.join(ROOT, 'tasks', s);
const fail = msg => { throw new Error(msg); };
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const now = () => new Date().toISOString().slice(0, 16) + 'Z';

// How to start each agent without a person. The prompt goes to stdin, or last among the arguments when `stdin` is false.
const COMMANDS = {
  claude: { command: ['claude', '-p', '--permission-mode', 'auto'], stdin: true },
  codex: { command: ['codex', 'exec', '--approve-for-me', '-'], stdin: true },
  agy: { command: ['agy', '--mode', 'auto', '-p'], stdin: false },
};
let AGENTS = Object.keys(COMMANDS), CHECK;
// tasks/config.json is optional: { "check": "pytest", "agents": { "claude-2": "claude", "aider": ["aider", "--message"] } }
function configure() {
  const file = path.join(ROOT, 'tasks', 'config.json');
  if (!fs.existsSync(file)) return;
  const wrong = why => fail(`Cannot use tasks/config.json: ${why}`);
  let c; try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { wrong(e.message); }
  if (!c || typeof c !== 'object') wrong('it must be an object');
  for (const key of Object.keys(c)) if (!['check', 'agents'].includes(key)) wrong(`unknown setting "${key}"`);
  if (c.check !== undefined && (typeof c.check !== 'string' || !c.check.trim())) wrong('"check" must be a command');
  CHECK = c.check;
  for (const [name, how] of Object.entries(c.agents ?? {})) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || ['any', 'owner'].includes(name) || AGENTS.includes(name)) wrong(`"${name}" cannot be the name of a new agent`);
    if (typeof how === 'string' && Object.hasOwn(COMMANDS, how)) COMMANDS[name] = { ...COMMANDS[how], like: COMMANDS[how].like ?? how };
    else if (Array.isArray(how) && how.length && how.every(x => x && typeof x === 'string')) COMMANDS[name] = { command: how, stdin: false };
    else wrong(`"${name}" must be the name of another agent, or a list with a command`);
  }
  AGENTS = Object.keys(COMMANDS);
}

// mkdir is atomic, so only one process can hold the lock at a time. A folder inside the lock is named after the process
// that holds it. The lock uses folders and no files, because Git ignores empty folders and never commits it.
const LOCK = path.join(ROOT, 'tasks', '.lock'), GUARD = `${LOCK}-cleanup`, LOCK_WAIT = 300_000;
const remove = p => fs.rmSync(p, { recursive: true, force: true });
const old = (p, ms = 30_000) => Date.now() - fs.statSync(p).mtimeMs > ms;
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
function abandoned() {
  if (!old(LOCK)) return false;
  const pid = fs.readdirSync(LOCK).find(f => /^\d+$/.test(f));
  return !pid || !alive(Number(pid));
}
// Only one process at a time may remove an abandoned lock. Otherwise a slow one could remove the lock of the next owner.
function removeAbandoned() {
  if (!abandoned()) return;
  // The cleanup takes milliseconds, so an old guard was left behind by a process that died.
  try { fs.mkdirSync(GUARD); } catch { if (old(GUARD)) remove(GUARD); return; }
  try { if (abandoned()) remove(LOCK); } finally { remove(GUARD); }
}
function locked(fn) {
  const start = Date.now();
  for (let told = false; ;) {
    try { fs.mkdirSync(LOCK); break; } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      const waited = Date.now() - start;
      // Windows gives EPERM for a moment while a folder is being deleted. After that, it means that the folder is read-only.
      if (e.code !== 'EEXIST' && waited > 2000 && !fs.existsSync(LOCK)) fail(`Cannot write to the tasks folder: ${e.message}`);
      try { removeAbandoned(); } catch {}
      if (waited > LOCK_WAIT) fail('The board has been locked for 5 minutes. If no agent is running, delete tasks/.lock');
      if (waited > 10_000 && !told) { told = true; console.error('Waiting for another command to finish with the board ...'); }
      sleep(25);
    }
  }
  try { fs.mkdirSync(path.join(LOCK, String(process.pid))); return fn(); } finally { try { remove(LOCK); } catch {} }
}
// Git hooks can take minutes, and this process can do nothing else meanwhile. A thread keeps the lock looking new, also to
// an agent in a sandbox that cannot see this process.
function keepingLock(fn) {
  const worker = new Worker(`const { workerData } = require('node:worker_threads'), fs = require('node:fs');
    setInterval(() => { try { fs.utimesSync(workerData, new Date(), new Date()); } catch {} }, 2000);`, { eval: true, workerData: LOCK });
  worker.on('error', () => {}); worker.unref();
  try { return fn(); } finally { worker.terminate(); }
}

const KEYS = ['title', 'area', 'for', 'priority', 'after', 'attempts', 'agent', 'since', 'claim', 'runner', 'started', 'ready', 'spent'];
function read(state, file) {
  const text = fs.readFileSync(path.join(dir(state), file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/) || fail('the header between two lines with --- is missing');
  const t = { state, file, id: file.slice(0, 3), body: m[2], other: [] };
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':'), key = line.slice(0, i).trim();
    if (i > 0 && KEYS.includes(key)) t[key] = line.slice(i + 1).trim(); else if (line.trim()) t.other.push(line);
  }
  t.title ||= file.slice(4, -3); t.for ||= 'any'; t.priority = Number(t.priority) || 2; t.attempts = Number(t.attempts) || 0;
  if (!t.area) fail('the header has no area');
  t.area = area(t.area); t.after = numbers(t.after);
  if (t.for !== 'any' && !AGENTS.includes(t.for)) fail(`"for" must be any, ${AGENTS.join(', ')}`);
  return t;
}
// Call these only while holding the lock. Otherwise another agent may move a file, or be halfway through changing it.
// People can edit the task files, so one file with a mistake must not stop the rest of the board.
function scan(s) {
  const good = [], bad = [];
  for (const file of fs.readdirSync(dir(s)).filter(f => f.endsWith('.md')).sort()) {
    try { good.push(/^\d{3}-/.test(file) ? read(s, file) : fail('the name must start with three digits and a hyphen')); }
    catch (e) { bad.push({ id: file.slice(0, 3), where: `tasks/${s}/${file}`, why: e.message }); }
  }
  return { good, bad };
}
// The whole board. Two files can get the same number, for example after a merge. Then neither can be used.
function scanAll() {
  const all = Object.fromEntries(STATES.map(s => [s, scan(s)])), tasks = STATES.flatMap(s => all[s].good), bad = STATES.flatMap(s => all[s].bad);
  for (const t of tasks) {
    const twin = tasks.find(x => x !== t && x.id === t.id);
    if (twin) { t.twin = true; bad.push({ id: t.id, where: `tasks/${t.state}/${t.file}`, why: `the number ${t.id} is also used by tasks/${twin.state}/${twin.file}` }); }
  }
  return { ...Object.fromEntries(STATES.map(s => [s, all[s].good])), tasks, bad };
}
// Renaming is atomic, so a crash cannot leave half a file. Windows can refuse for a moment while another program reads it.
function move(from, to) {
  for (let i = 0; ; i++) try { return fs.renameSync(from, to); } catch (e) { if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; sleep(25); }
}
function write(file, text) { const part = `${file}.part`; fs.writeFileSync(part, text); move(part, file); }
function save(t, state = t.state) {
  const text = v => Array.isArray(v) ? v.join(', ') : v;
  const head = [...KEYS.filter(k => t[k] !== undefined && text(t[k]) !== '').map(k => `${k}: ${text(t[k])}`), ...(t.other ?? [])].join('\n');
  write(path.join(dir(t.state), t.file), `---\n${head}\n---\n${t.body}`);
  if (state !== t.state) { move(path.join(dir(t.state), t.file), path.join(dir(state), t.file)); t.state = state; }
  return t;
}
const number = id => /^\d{1,3}$/.test(id ?? '') ? id.padStart(3, '0') : fail(`Give the number of the task, got "${id ?? ''}"`);
function numbers(text) { return (text || '').split(',').map(x => x.trim()).filter(Boolean).map(number); }
function find(id, ...states) {
  const want = number(id), { tasks, bad } = scanAll(), wrong = bad.find(b => b.id === want);
  if (wrong) fail(`Cannot use ${wrong.where}: ${wrong.why}`);
  return tasks.find(t => t.id === want && states.includes(t.state)) || fail(`No task ${want} in ${states.join('/')}`);
}
// The owner may act on every task, an agent only on the one it has claimed.
function claimed(id, who) {
  const t = find(id, 'doing');
  return who === 'owner' || t.agent === who ? t : fail(`Task ${t.id} belongs to ${t.agent || 'nobody'}, not ${who}`);
}
const person = who => who === 'owner' || AGENTS.includes(who) ? who : fail(`Say who you are: --agent ${AGENTS.join(', ')} or owner`);
const note = (t, who, msg) => { t.body = `${t.body.trimEnd()}\n\n**${now()} ${who}:** ${msg}\n`; };

export function area(a) {
  const given = String(a ?? '').trim();
  if (!given) fail('Name the folder the task may change, with --area <path>');
  const n = path.posix.normalize(given.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (!n || /[\r\n]/.test(n) || n === '..' || n.startsWith('../') || n.startsWith('/') || /^[a-z]:/i.test(n)) fail(`Area must be a path inside the project, got "${a}"`);
  if (/^tasks(\/|$)|(^|\/)\.git(\/|$)/i.test(n)) fail(`Area cannot be ${n}, because the board or Git uses it`);
  return n;
}
// Windows and macOS see "Docs" and "docs" as the same folder, so the board does too.
export function overlaps(a, b) {
  [a, b] = [a.toLowerCase(), b.toLowerCase()];
  return a === '.' || b === '.' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

const LETTERS = { æ: 'ae', ø: 'o', å: 'a', ß: 'ss' };
function add(title, o) {
  if (!title?.trim()) fail('Give the task a title');
  const who = o.for || 'any';
  if (who !== 'any' && !AGENTS.includes(who)) fail(`--for must be any, ${AGENTS.join(', ')}`);
  const where = area(o.area), priority = whole(o, 'priority', 2, 3), after = numbers(o.after);
  return locked(() => {
    for (const id of after) find(id, ...STATES);
    const next = Math.max(0, ...STATES.flatMap(s => fs.readdirSync(dir(s))).filter(f => /^\d{3}-/.test(f)).map(f => parseInt(f))) + 1;
    if (next > 999) fail('The board is full: task numbers stop at 999. Move the old files out of tasks/done to start again.');
    const id = String(next).padStart(3, '0');
    const plain = title.toLowerCase().replace(/[æøåß]/g, c => LETTERS[c]).normalize('NFKD').replace(/\p{M}/gu, '');
    const slug = plain.replace(/[^a-z0-9]+/g, '-').slice(0, 50).replace(/^-|-$/g, '') || 'task';
    const body = `\n## Goal\n${o.goal || title}\n\n## Done when\n${o.done || '- The goal is met and checked.'}\n\n## Log\n`;
    return save({ state: 'todo', file: `${id}-${slug}.md`, id, title: title.replace(/\s+/g, ' ').trim(), area: where, for: who, priority, after, attempts: 0, body });
  });
}
const waitsFor = (t, all) => t.after.filter(id => !all.done.some(d => d.id === id));
function claim(agent, id, runner) {
  if (!AGENTS.includes(agent)) fail(`--agent must be ${AGENTS.join(', ')}`);
  const want = id === undefined ? null : number(id);
  return locked(() => {
    const all = scanAll(), lost = all.bad.find(b => b.where.startsWith('tasks/doing/'));
    if (lost) fail(`Cannot read ${lost.where}: ${lost.why}. Correct it first, because the board cannot see which folder is in use.`);
    const mine = all.doing.find(t => t.agent === agent);
    if (mine) fail(`${agent} already has task ${mine.id}. Finish it, ask a question or give it back first.`);
    const parked = [...all.blocked, ...all.todo], closed = [...all.doing, ...parked.filter(unfinished)];
    // Says why a task cannot be claimed.
    const obstacle = t => {
      if (t.twin) return `Two files have the number ${t.id}`;
      if (!['any', agent].includes(t.for)) return `Task ${t.id} is reserved for ${t.for}`;
      const first = waitsFor(t, all), other = closed.find(b => b.id !== t.id && overlaps(b.area, t.area));
      if (first.length) return `Task ${t.id} waits for ${first.join(', ')}`;
      if (other) return `Task ${t.id} must wait, because ${other.id} ${other.state === 'doing' ? 'is in progress' : 'has unfinished changes'} in ${other.area}`;
    };
    if (want) {
      const t = find(want, ...STATES);
      if (t.state !== 'todo') fail(`Task ${want} cannot be claimed, because it is in "${t.state}"`);
      if (obstacle(t)) fail(obstacle(t));
    }
    const [t] = all.todo.filter(t => (!want || t.id === want) && !obstacle(t)).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    if (!t) return null;
    // Earlier tasks here have no changes left. Changes from now on belong to this task, so two tasks never wait for each other.
    for (const p of parked) if (p.id !== t.id && p.started && overlaps(p.area, t.area)) save({ ...p, started: '' });
    const ticket = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    return save({ ...t, agent, since: new Date().toISOString().slice(0, 19) + 'Z', claim: ticket, runner: runner ? 'yes' : '', started: 'yes', attempts: t.attempts + 1 }, 'doing');
  });
}

// Starts a program and waits for it. It is stopped, with everything it has started, after a time limit or Ctrl+C.
function execute(command, args, { minutes, input, onOutput, ...options }) {
  return new Promise(resolve => {
    const windows = process.platform === 'win32', signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const p = spawn(command, args, { ...options, detached: !windows }); // on Linux and macOS: a group that can be stopped together
    let why, force, ended;
    const kill = signal => { try { windows ? spawnSync('taskkill', ['/T', '/F', '/PID', String(p.pid)]) : process.kill(-p.pid, signal); } catch {} };
    const stop = reason => { if (why || !p.pid) return; why = reason; kill('SIGTERM'); force = setTimeout(kill, 5000, 'SIGKILL'); };
    const interrupt = () => stop('stopped by the owner');
    const timer = setTimeout(stop, minutes * 60_000, `stopped after ${minutes} minutes`);
    for (const s of signals) process.on?.(s, interrupt);
    const finish = (ok, result) => {
      if (why) kill('SIGKILL'); // what is left of the group
      clearTimeout(timer); clearTimeout(force); clearTimeout(ended);
      for (const s of signals) process.off?.(s, interrupt);
      resolve({ ok: ok && !why, result: why ?? result, interrupted: why === 'stopped by the owner' });
    };
    if (onOutput) for (const s of [p.stdout, p.stderr]) { s?.setEncoding('utf8'); s?.on('data', onOutput); }
    if (input !== undefined) { p.stdin.on('error', () => {}); p.stdin.end(input); }
    const end = (code, signal) => finish(code === 0, signal ? `stopped by ${signal}` : `exit code ${code}`);
    p.on('error', e => finish(false, `could not start: ${e.message}`));
    p.on('close', end);
    // Something left in the background can keep the output open, so do not wait for it.
    p.on('exit', (...a) => { ended = setTimeout(end, 1000, ...a); });
  });
}

// A folder name in a task may differ from the real one in upper and lower case, also on Linux.
function realFolder(a) {
  let d = ROOT;
  for (const part of a.split('/').filter(x => x !== '.')) {
    const same = fs.existsSync(path.join(d, part)) || !fs.existsSync(d) ? part : fs.readdirSync(d).find(f => f.toLowerCase() === part.toLowerCase());
    d = path.join(d, same ?? part);
  }
  return d;
}
function hasCheck(d) {
  const file = path.join(d, 'package.json');
  if (!fs.existsSync(file)) return false;
  try { return Boolean(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).scripts?.check); } catch (e) { return fail(`Cannot read ${path.relative(ROOT, file)}: ${e.message}`); }
}
function checksInside(d) {
  let entries; try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { if (['ENOENT', 'ENOTDIR'].includes(e.code)) return []; throw e; }
  return entries.filter(e => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')).map(e => path.join(d, e.name)).flatMap(x => hasCheck(x) ? [x] : checksInside(x));
}
function checkAbove(d) {
  while (path.resolve(d) !== ROOT) { d = path.dirname(d); if (hasCheck(d)) return [d]; }
  return [];
}
// Runs the "check" script of the area. If it has none, runs the ones in the folders inside it, and the closest one above it.
// A check command in tasks/config.json replaces all of this. Returns what was checked.
async function check(t) {
  const start = realFolder(t.area), folders = CHECK ? [ROOT] : hasCheck(start) ? [start] : [...checksInside(start), ...checkAbove(start)];
  const names = folders.map(d => path.relative(ROOT, d) || '.');
  for (const [i, cwd] of folders.entries()) {
    let output = '';
    const r = await execute(CHECK ?? 'npm run check', [], { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'], minutes: 10, onOutput: text => { output = (output + text).slice(-3000); } });
    if (!r.ok) fail(`Checks failed in ${names[i]} (${r.result}), so the task is not done:\n${output}`);
  }
  return names.length ? `checks passed in ${names.join(', ')}` : 'no check script found, so nothing was checked';
}
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: Infinity, env: { ...process.env, LC_ALL: 'C' } });
// The project can also be a folder inside a larger repository.
function hasGit() {
  try { git('rev-parse', '--git-dir'); return true; } catch (e) {
    let d = ROOT; while (!fs.existsSync(path.join(d, '.git')) && path.dirname(d) !== d) d = path.dirname(d);
    if (!fs.existsSync(path.join(d, '.git')) && (!e.status || /not a git repository/i.test(e.stderr))) return false;
    return fail(e.code === 'ENOENT' ? 'The project is in a Git repository, but the git program was not found' : e.message);
  }
}
// With icase, Git needs the path from the top.
const spec = p => p === '.' ? '.' : `:(top,icase,literal)${git('rev-parse', '--show-prefix').replace(/\r?\n$/, '')}${p}`;
// True when a task was started and then put away with changes that are not committed. Its folder stays closed to other tasks.
const unfinished = t => t.started === 'yes' && hasGit() && git('status', '--porcelain', '--', spec(t.area), ':(exclude)tasks').trim() !== '';
// Commits only this task's area and the board, so other agents' unfinished work is left alone. Call it while holding the lock.
function commit(t, message) {
  if (!hasGit()) return 'no git repository, nothing committed';
  const paths = [t.area, 'tasks'].map(spec);
  try {
    // Git refuses a path without files, such as an empty or ignored folder.
    const found = paths.filter(p => git('ls-files', '--cached', '--others', '--exclude-standard', '--', p).trim());
    if (found.length) git('add', '-A', '--', ...found);
    const changed = paths.filter(p => git('diff', '--cached', '--name-only', '--', p).trim());
    if (!changed.length) return 'nothing to commit';
    const by = [t.agent, COMMANDS[t.agent]?.like].includes('claude') ? '\n\nCo-Authored-By: Claude <noreply@anthropic.com>' : `\n\nWorked-by: ${t.agent || 'owner'}`;
    keepingLock(() => git('commit', '-q', '-m', `${message}${by}`, '--', ...changed));
    return `committed ${git('rev-parse', '--short', 'HEAD').trim()}${changed.includes(paths[0]) ? '' : `, with no changes in ${t.area}`}`;
  } catch (e) {
    try { git('reset', '-q', '--', ...paths); } catch {}
    throw e;
  }
}
// Adds the minutes since the task was claimed to what the agent has used on it before.
const times = t => (t.spent || '').split(',').map(x => x.trim().split(' ')).filter(x => x[1] > 0).map(([who, m]) => [who, Number(m)]);
const minutesSince = t => Math.max(0, Math.floor((Date.now() - Date.parse(t.since)) / 60_000)) || 0;
function putAway(t) {
  const spent = new Map(times(t)), used = minutesSince(t);
  if (t.agent && used) spent.set(t.agent, (spent.get(t.agent) ?? 0) + used);
  t.spent = [...spent].map(x => x.join(' ')).join(', ');
  t.ready = t.claim = t.runner = '';
}
// Closes and commits as one step. If the commit fails, the task goes back to "doing" as it was, so it can be tried again.
function close(t, who, summary) {
  const before = fs.readFileSync(path.join(dir('doing'), t.file), 'utf8');
  if (summary) note(t, who, summary);
  putAway(t); t.started = '';
  save(t, 'done');
  try { return commit(t, `${t.id}: ${t.title}`); } catch (e) {
    write(path.join(dir('done'), t.file), before);
    move(path.join(dir('done'), t.file), path.join(dir('doing'), t.file));
    return fail(`The commit failed, so task ${t.id} is not done:\n${e.message}`);
  }
}
async function finish(id, summary, who) {
  if (!summary) fail('Say in one or two sentences what was done and how it was checked');
  person(who);
  const first = locked(() => claimed(id, who)), checked = await check(first);
  return locked(() => {
    // The checks can take minutes, so read the task again. It may have been given back or claimed anew in the meantime.
    const t = claimed(id, who);
    if (t.claim !== first.claim || t.agent !== first.agent) fail(`Task ${t.id} was claimed again while the checks ran, so it is not closed`);
    if (!process.env.WORK_RUNNER) return `${t.id} is done: ${checked}, ${close(t, who, summary)}`;
    // The runner closes and commits: Codex cannot write to .git from inside its sandbox. Until then the folder stays closed.
    note(t, who, summary); t.ready = 'yes'; save(t);
    return `${t.id} is finished: ${checked}. The runner will close and commit it, so you can stop here.`;
  });
}
const shelve = t => { putAway(t); if (!unfinished(t)) t.started = ''; };
function park(t, who, question) { note(t, who, `NEEDS OWNER: ${question}`); if (t.state === 'doing') shelve(t); return save(t, 'blocked'); }
function giveBack(t, who, why) { note(t, who, why); shelve(t); t.agent = t.since = ''; return save(t, 'todo'); }
function block(id, question, who) {
  if (!question) fail('Write the question for the owner');
  person(who);
  return locked(() => { const t = find(id, 'doing', 'todo'); return park(t.state === 'doing' ? claimed(id, who) : t, who, question); });
}
const answer = (id, a) => a ? locked(() => { const t = find(id, 'blocked'); note(t, 'owner', a); t.attempts = 0; t.agent = t.since = ''; return save(t, 'todo'); }) : fail('Write the answer');
const release = (id, why, who) => { person(who); return locked(() => giveBack(claimed(id, who), who, why || 'released')); };

const duration = m => m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}min`;
// The last question in the file, without what was written after it.
const question = t => t.body.includes('NEEDS OWNER: ') ? t.body.split('NEEDS OWNER: ').at(-1).split(/\n\n\*\*\d{4}-/)[0].trim().split('\n').join('\n       ') : `There is no question in tasks/blocked/${t.file}`;
function status() {
  return locked(() => {
    const all = scanAll(), { todo, doing, blocked, done, tasks, bad } = all, out = [];
    const line = t => `  ${t.id}  ${t.title}  [${t.area}]${t.for !== 'any' ? ` for ${t.for}` : ''}${t.priority !== 2 ? `, priority ${t.priority}` : ''}${t.attempts > 1 ? `, tried ${t.attempts} times` : ''}`;
    const left = t => unfinished(t) ? '\n       has unfinished changes, so its folder is closed to other tasks' : '';
    const waits = t => waitsFor(t, all).map(id => `\n       waits for ${id}${tasks.some(x => x.id === id) ? '' : ', which is not on the board'}`).join('');
    const work = t => {
      const m = minutesSince(t), stopped = t.runner && old(path.join(dir('doing'), t.file), 120_000);
      const hint = stopped ? 'its run has stopped' : m > 180 && !t.runner ? 'maybe abandoned' : '';
      return `${line(t)} by ${t.agent || 'nobody'}${m ? `, ${duration(m)}` : ''}${t.ready ? ', waiting for the commit' : ''}${hint ? `\n       ${hint}: node tools/work.mjs release ${t.id} --agent owner` : ''}`;
    };
    todo.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    if (bad.length) out.push('CANNOT USE', ...bad.map(b => `  ${b.where}: ${b.why}`), '');
    if (blocked.length) out.push('NEEDS YOU', ...blocked.map(t => `${line(t)}${left(t)}\n       ${question(t)}\n       reply: node tools/work.mjs answer ${t.id} "your answer"`), '');
    out.push(`IN PROGRESS (${doing.length})`, ...doing.map(work), '', `TO DO (${todo.length})`, ...todo.map(t => line(t) + waits(t) + left(t)), '');
    out.push(`DONE: ${done.length} of ${tasks.length}${tasks.length ? ` (${Math.floor(100 * done.length / tasks.length)}%)` : ''}`);
    const spent = new Map();
    for (const t of tasks) for (const [who, m] of [...times(t), ...(t.state === 'doing' && t.agent ? [[t.agent, minutesSince(t)]] : [])]) if (m) spent.set(who, (spent.get(who) ?? 0) + m);
    if (spent.size) out.push(`TIME: ${[...spent].map(([who, m]) => `${who} ${duration(m)}`).join(', ')}`);
    return out.join('\n');
  });
}

// Windows can only start .exe files directly. Tools from npm are .cmd files, and need cmd.exe with every special character escaped.
function startable(command, args) {
  if (process.platform !== 'win32') return [command, args, {}];
  const names = /\.\w+$/.test(command) ? [command] : ['.exe', '.cmd', '.bat'].map(x => command + x);
  const file = (process.env.PATH || '').split(path.delimiter).filter(Boolean).flatMap(d => names.map(n => path.join(d, n))).find(f => fs.existsSync(f)) ?? command;
  if (!/\.(cmd|bat)$/i.test(file)) return [file, args, {}];
  const caret = x => x.replace(/[()\][%!^"`<>&|;, *?]/g, '^$&');
  const quote = x => caret(caret(`"${x.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`)); // twice: the .cmd file reads them again
  return [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${[caret(file), ...args.map(quote)].join(' ')}"`], { windowsVerbatimArguments: true }];
}
async function launch(agent, t, minutes) {
  const prompt = `You are running unattended as "${agent}" in this project. Follow AGENTS.md. Your task is already claimed: tasks/doing/${t.file}. Read it, complete it, and check the result. `
    + `When it is finished run: \`node tools/work.mjs done ${t.id} "what you did and how you checked it" --agent ${agent}\`. `
    + `If only the owner can unblock it run: \`node tools/work.mjs block ${t.id} "your question" --agent ${agent}\`. Nobody can answer you during this run, so do not stop to ask.`;
  const { command: [name, ...first], stdin } = COMMANDS[agent];
  const [command, args, extra] = startable(name, stdin ? first : [...first, prompt]);
  // Shows in "status" that the run is still alive.
  const beat = setInterval(() => { try { fs.utimesSync(path.join(dir('doing'), t.file), new Date(), new Date()); } catch {} }, 30_000);
  try { return await execute(command, args, { ...extra, minutes, input: stdin ? prompt : undefined, cwd: ROOT, stdio: [stdin ? 'pipe' : 'ignore', 'inherit', 'inherit'], env: { ...process.env, WORK_RUNNER: '1' } }); }
  finally { clearInterval(beat); }
}
// Decides what happens to the task after the agent has stopped. Returns what to print, and whether to go on.
function settle(agent, t, { result, interrupted }) {
  return locked(() => {
    const after = scanAll().tasks.find(x => x.id === t.id);
    if (after?.state === 'done') return [`${t.id} is done`, !interrupted];
    if (after?.state === 'blocked') return [`${t.id} is waiting for an answer from the owner`, !interrupted];
    if (after?.state === 'doing' ? after.claim !== t.claim : after?.attempts !== t.attempts) return [`${t.id} was changed by somebody else (${result}). Stopping.`, false];
    if (after.ready) {
      try { return [`${t.id} is done: ${close(after)}`, !interrupted]; }
      catch (e) { park(find(t.id, 'doing'), agent, `The work is finished, but it could not be committed. ${e.message}`); return [`${e.message}\nStopping.`, false]; }
    }
    if (interrupted) after.attempts--; // not the agent's fault
    // Usually a usage limit or a crash, or the agent gave the task back. Stop here so a broken setup cannot burn through the board.
    if (after.attempts >= MAX_ATTEMPTS) park(after, agent, `${agent} stopped ${after.attempts} times without finishing (${result}). Look at the log and decide what to change.`);
    else if (after.state === 'doing') giveBack(after, agent, `stopped without finishing (${result})`);
    return [`${agent} did not finish ${t.id} (${result}). Stopping.`, false];
  });
}
async function run(agent, o) {
  const max = whole(o, 'max', 5, 999), minutes = o.minutes === undefined ? 60 : Number(o.minutes);
  if (!(minutes > 0 && minutes <= 1440)) fail(`--minutes must be a number above 0 and up to 1440, got "${o.minutes}"`);
  for (let n = 1; n <= max; n++) {
    const t = claim(agent, o.id, true);
    if (!t) return console.log(n === 1 ? 'No task is available for this agent.' : 'No more tasks available.');
    console.log(`\n=== ${agent} starts ${t.id}: ${t.title} (${n} of at most ${max})\n`);
    const [text, goOn] = settle(agent, t, await launch(agent, t, minutes));
    console.log(`\n=== ${text}`);
    if (!goOn) { process.exitCode = 1; return; }
    if (o.id) return;
  }
}

const HELP = `node tools/work.mjs <command>
  status                                     what is happening, and what needs the owner
  add "title" --area <path> [--goal "..."] [--done "..."] [--for <name>] [--priority 1-3] [--after 001,002]
  next --agent <name> [--id 012]             claim a task (never one whose area is in use)
  done <id> "summary" --agent <name>         run checks, close and commit
  block <id> "question" --agent <name>       park it for the owner, then take another task
  answer <id> "answer"                       owner's reply, puts it back on the board
  release <id> ["why"] --agent <name>        give a task back
  run --agent <name> [--max 5] [--minutes 60] [--id 012]   work through tasks unattended

  <name> is claude, codex, agy, or an agent from tasks/config.json. The owner can use "--agent owner" with done, block and release.
  Put -- before texts that start with a hyphen: done --agent claude -- 001 "--fast works"`;
// For each command: how many texts it takes, and which options.
const USAGE = {
  status: [0], add: [1, 'area', 'goal', 'done', 'for', 'priority', 'after'], next: [0, 'agent', 'id'], done: [2, 'agent'],
  block: [2, 'agent'], answer: [2], release: [2, 'agent'], run: [0, 'agent', 'max', 'minutes', 'id'],
};
function whole(o, name, standard, max) {
  if (o[name] === undefined) return standard;
  const n = Number(o[name]);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : fail(`--${name} must be a whole number from 1 to ${max}, got "${o[name]}"`);
}
function parse(cmd, rest) {
  const [texts, ...names] = USAGE[cmd], o = {}, pos = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--') { pos.push(...rest.slice(i + 1)); break; }
    if (!rest[i].startsWith('--')) { pos.push(rest[i]); continue; }
    const [, name, , value] = rest[i].match(/^--([^=]*)(=([\s\S]*))?$/);
    if (!names.includes(name)) fail(`${cmd} has no option --${name}. Put -- before texts that start with a hyphen.`);
    if (value === undefined && (rest[i + 1] === undefined || rest[i + 1].startsWith('--'))) fail(`--${name} needs a value. Write --${name}="--text" if it starts with a hyphen.`);
    o[name] = value ?? rest[++i];
    if (!o[name].trim()) fail(`--${name} needs a value`);
  }
  if (pos.length > texts) fail(`Too many texts for ${cmd}. Put quotes around a text with spaces.`);
  return [o, pos];
}
async function main([cmd, ...rest]) {
  if (!cmd || ['help', '--help', '-h'].includes(cmd) || rest[0] === '--help') return console.log(HELP);
  if (!Object.hasOwn(USAGE, cmd)) { console.log(HELP); process.exitCode = 1; return; }
  for (const s of STATES) fs.mkdirSync(dir(s), { recursive: true });
  configure();
  const [o, pos] = parse(cmd, rest);
  const show = t => console.log(`${t.id} -> tasks/${t.state}/${t.file}`);
  switch (cmd) {
    case 'status': return console.log(status());
    case 'add': return show(add(pos[0], o));
    case 'next': { const t = claim(o.agent, o.id); return t ? show(t) : console.log('No task is available for this agent.'); }
    case 'done': return console.log(await finish(pos[0], pos[1], o.agent));
    case 'block': return show(block(pos[0], pos[1], o.agent));
    case 'answer': return show(answer(pos[0], pos[1]));
    case 'release': return show(release(pos[0], pos[1], o.agent));
    case 'run': return run(o.agent, o);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
