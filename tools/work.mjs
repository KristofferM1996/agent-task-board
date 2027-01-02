#!/usr/bin/env node
// Shared task board for every agent (Claude Code, Codex, Antigravity). Run without arguments for help.
// A task is a markdown file. The folder it sits in is its state: tasks/todo, doing, blocked or done.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(process.env.WORK_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const STATES = ['todo', 'doing', 'blocked', 'done'];
const AGENTS = ['claude', 'codex', 'agy'];
const MAX_ATTEMPTS = 2;
const dir = s => path.join(ROOT, 'tasks', s);
const fail = msg => { throw new Error(msg); };
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const now = () => new Date().toISOString().slice(0, 16) + 'Z';
for (const s of STATES) fs.mkdirSync(dir(s), { recursive: true });

// mkdir is atomic, so only one process can hold the lock at a time. A folder inside the lock is named after the process
// that holds it. The lock uses folders and no files, because Git ignores empty folders and never commits it.
const LOCK = path.join(ROOT, 'tasks', '.lock'), LOCK_WAIT = 300_000;
const clear = lock => { for (const f of fs.readdirSync(lock)) fs.rmdirSync(path.join(lock, f)); fs.rmdirSync(lock); };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
function abandoned() {
  if (Date.now() - fs.statSync(LOCK).mtimeMs < 30_000) return false;
  const pid = Number(fs.readdirSync(LOCK)[0]);
  return !pid || !alive(pid);
}
// Only one process at a time may remove an abandoned lock. Otherwise a slow one could remove the lock of the next owner.
function removeAbandoned() {
  if (!abandoned()) return;
  const guard = `${LOCK}-cleanup`;
  fs.mkdirSync(guard);
  try { if (abandoned()) clear(LOCK); } finally { fs.rmdirSync(guard); }
}
function locked(fn) {
  const start = Date.now();
  for (let told = false; ;) {
    try { fs.mkdirSync(LOCK); break; } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      try { removeAbandoned(); } catch {}
      const waited = Date.now() - start;
      if (waited > LOCK_WAIT) fail('The board has been locked for 5 minutes. If no agent is running, delete tasks/.lock and tasks/.lock-cleanup');
      if (waited > 10_000 && !told) { told = true; console.error('Waiting for another command to finish with the board ...'); }
      sleep(25);
    }
  }
  try { fs.mkdirSync(path.join(LOCK, String(process.pid))); return fn(); } finally { try { clear(LOCK); } catch {} }
}

function read(state, file) {
  const text = fs.readFileSync(path.join(dir(state), file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/) || fail('the header between two lines with --- is missing');
  const t = { state, file, body: m[2] };
  for (const line of m[1].split('\n')) { const i = line.indexOf(':'); if (i > 0) t[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  t.id = file.slice(0, 3); t.title ||= file.slice(4, -3); t.for ||= 'any'; t.priority = Number(t.priority) || 2; t.attempts = Number(t.attempts) || 0;
  if (!t.area) fail('the header has no area');
  t.area = area(t.area);
  if (t.for !== 'any' && !AGENTS.includes(t.for)) fail(`"for" must be any, ${AGENTS.join(', ')}`);
  return t;
}
// Call these only while holding the lock. Otherwise another agent may move a file, or be halfway through writing it.
// People can edit the task files, so one file with a mistake must not stop the rest of the board.
function scan(s) {
  const good = [], bad = [];
  for (const file of fs.readdirSync(dir(s)).filter(f => f.endsWith('.md')).sort()) {
    try { good.push(/^\d{3}-/.test(file) ? read(s, file) : fail('the name must start with three digits and a hyphen')); }
    catch (e) { bad.push({ id: file.slice(0, 3), where: `tasks/${s}/${file}`, why: e.message }); }
  }
  return { good, bad };
}
const list = s => scan(s).good;
function save(t, state = t.state) {
  const keys = ['title', 'area', 'for', 'priority', 'attempts', 'agent', 'since', 'started', 'ready'];
  const head = keys.filter(k => t[k] !== undefined && t[k] !== '').map(k => `${k}: ${t[k]}`).join('\n');
  fs.writeFileSync(path.join(dir(t.state), t.file), `---\n${head}\n---\n${t.body}`);
  if (state !== t.state) { fs.renameSync(path.join(dir(t.state), t.file), path.join(dir(state), t.file)); t.state = state; }
  return t;
}
const number = id => /^\d{1,3}$/.test(id ?? '') ? id.padStart(3, '0') : fail(`Give the number of the task, got "${id ?? ''}"`);
function find(id, ...states) {
  const want = number(id), all = states.map(scan), t = all.flatMap(x => x.good).find(t => t.id === want);
  if (t) return t;
  const bad = all.flatMap(x => x.bad).find(b => b.id === want);
  return fail(bad ? `Cannot read ${bad.where}: ${bad.why}` : `No task ${want} in ${states.join('/')}`);
}
// The owner may act on every task, an agent only on the one it has claimed.
function claimed(id, who) {
  const t = find(id, 'doing');
  return who === 'owner' || t.agent === who ? t : fail(`Task ${t.id} belongs to ${t.agent}, not ${who}`);
}
const person = who => who === 'owner' || AGENTS.includes(who) ? who : fail(`Say who you are: --agent ${AGENTS.join(', ')} or owner`);
const note = (t, who, msg) => { t.body = `${t.body.trimEnd()}\n\n**${now()} ${who}:** ${msg}\n`; };

export function area(a) {
  const n = path.posix.normalize(String(a || '').replace(/\\/g, '/')).replace(/\/+$/, '');
  if (!a || /[\r\n]/.test(a) || n.startsWith('..') || n.startsWith('/') || /^[a-z]:/i.test(n)) fail(a ? `Area must be a path inside the project, got "${a}"` : 'Name the folder the task may change, with --area <path>');
  return n;
}
// Windows and macOS see "Docs" and "docs" as the same folder, so the board does too.
export function overlaps(a, b) {
  [a, b] = [a.toLowerCase(), b.toLowerCase()];
  return a === '.' || b === '.' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

function add(title, o) {
  if (!title) fail('Give the task a title');
  const who = o.for || 'any';
  if (who !== 'any' && !AGENTS.includes(who)) fail(`--for must be any, ${AGENTS.join(', ')}`);
  const where = area(o.area), priority = whole(o, 'priority', 2, 3);
  return locked(() => {
    const next = Math.max(0, ...STATES.flatMap(s => fs.readdirSync(dir(s))).filter(f => /^\d{3}-/.test(f)).map(f => parseInt(f))) + 1;
    if (next > 999) fail('The board is full: task numbers stop at 999. Move the old files out of tasks/done to start again.');
    const id = String(next).padStart(3, '0');
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50).replace(/^-|-$/g, '') || 'task';
    const body = `\n## Goal\n${o.goal || title}\n\n## Done when\n${o.done || '- The goal is met and checked.'}\n\n## Log\n`;
    return save({ state: 'todo', file: `${id}-${slug}.md`, id, title: title.replace(/\s+/g, ' ').trim(), area: where, for: who, priority, attempts: 0, body });
  });
}
function claim(agent, id) {
  if (!AGENTS.includes(agent)) fail(`--agent must be ${AGENTS.join(', ')}`);
  const want = id === undefined ? null : number(id);
  return locked(() => {
    const { good: busy, bad } = scan('doing');
    if (bad.length) fail(`Cannot read ${bad[0].where}: ${bad[0].why}. Correct it first, because the board cannot see which folder is in use.`);
    const mine = busy.find(t => t.agent === agent);
    if (mine) fail(`${agent} already has task ${mine.id}. Finish it, ask a question or give it back first.`);
    const todo = list('todo'), reserved = todo.find(t => t.id === want && !['any', agent].includes(t.for));
    if (reserved) fail(`Task ${want} is reserved for ${reserved.for}`);
    const closed = [...busy, ...[...list('blocked'), ...todo].filter(unfinished)];
    const free = todo.filter(t => (want ? t.id === want : ['any', agent].includes(t.for)) && !closed.some(b => b.id !== t.id && overlaps(b.area, t.area)))
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    if (!free.length) return null;
    return save({ ...free[0], agent, since: now(), started: 'yes', attempts: free[0].attempts + 1 }, 'doing');
  });
}

// Runs the closest "check" script, from the task's area and up to the project folder. Returns what was checked.
function check(t) {
  for (let d = path.join(ROOT, t.area); ; d = path.dirname(d)) {
    const file = path.join(d, 'package.json'), where = path.relative(ROOT, d) || '.';
    if (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).scripts?.check) {
      // Without maxBuffer, Node stops a check that prints more than 1 MB.
      const r = spawnSync('npm run check', { cwd: d, shell: true, encoding: 'utf8', timeout: 600_000, maxBuffer: Infinity });
      if (r.status !== 0) fail(`Checks failed in ${where}${r.error ? ` (${r.error.code === 'ETIMEDOUT' ? 'stopped after 10 minutes' : r.error.message})` : ''}, so the task is not done:\n${((r.stdout || '') + (r.stderr || '')).slice(-3000)}`);
      return `checks passed in ${where}`;
    }
    if (path.resolve(d) === ROOT) return 'no check script found, so nothing was checked';
  }
}
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: Infinity, env: { ...process.env, LC_ALL: 'C' } });
// The project can also be a folder inside a larger repository.
function hasGit() {
  try { git('rev-parse', '--git-dir'); return true; } catch (e) {
    if (fs.existsSync(path.join(ROOT, '.git')) || (e.status && !/not a git repository/i.test(e.stderr))) throw e;
    return false;
  }
}
// A folder name in a task may differ from the real one in upper and lower case. With icase, Git needs the path from the top.
const spec = p => p === '.' ? '.' : `:(top,icase,literal)${git('rev-parse', '--show-prefix').trim()}${p}`;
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
    const by = t.agent === 'claude' ? '\n\nCo-Authored-By: Claude <noreply@anthropic.com>' : `\n\nWorked-by: ${t.agent || 'owner'}`;
    git('commit', '-q', '-m', `${message}${by}`, '--', ...changed);
    return `committed ${git('rev-parse', '--short', 'HEAD').trim()}${changed.includes(paths[0]) ? '' : `, with no changes in ${t.area}`}`;
  } catch (e) {
    try { git('reset', '-q', '--', ...paths); } catch {}
    throw e;
  }
}
// Closes and commits as one step. If the commit fails, the task goes back to "doing" as it was, so it can be tried again.
function close(t, who, summary) {
  const before = fs.readFileSync(path.join(dir('doing'), t.file), 'utf8');
  if (summary) note(t, who, summary);
  t.ready = t.started = '';
  save(t, 'done');
  try { return commit(t, `${t.id}: ${t.title}`); } catch (e) {
    fs.writeFileSync(path.join(dir('done'), t.file), before);
    fs.renameSync(path.join(dir('done'), t.file), path.join(dir('doing'), t.file));
    fail(`The commit failed, so task ${t.id} is not done:\n${e.message}`);
  }
}
function finish(id, summary, who) {
  if (!summary) fail('Say in one or two sentences what was done and how it was checked');
  person(who);
  const first = locked(() => claimed(id, who)), checked = check(first);
  return locked(() => {
    // The checks can take minutes, so read the task again. It may have been given back or claimed anew in the meantime.
    const t = claimed(id, who);
    if (t.agent !== first.agent || t.attempts !== first.attempts) fail(`Task ${t.id} was claimed again while the checks ran, so it is not closed`);
    if (!process.env.WORK_RUNNER) return `${t.id} is done: ${checked}, ${close(t, who, summary)}`;
    // The runner closes and commits: Codex cannot write to .git from inside its sandbox. Until then the folder stays closed.
    note(t, who, summary); t.ready = 'yes'; save(t);
    return `${t.id} is finished: ${checked}. The runner will close and commit it, so you can stop here.`;
  });
}
function park(t, who, question) { note(t, who, `NEEDS OWNER: ${question}`); t.ready = ''; return save(t, 'blocked'); }
function giveBack(t, who, why) { note(t, who, why); t.agent = t.since = t.ready = ''; return save(t, 'todo'); }
function block(id, question, who) {
  if (!question) fail('Write the question for the owner');
  person(who);
  return locked(() => { const t = find(id, 'doing', 'todo'); return park(t.state === 'doing' ? claimed(id, who) : t, who, question); });
}
const answer = (id, a) => a ? locked(() => { const t = find(id, 'blocked'); note(t, 'owner', a); t.attempts = 0; t.agent = t.since = ''; return save(t, 'todo'); }) : fail('Write the answer');
const release = (id, why, who) => { person(who); return locked(() => giveBack(claimed(id, who), who, why || 'released')); };

function status() {
  return locked(() => {
    const all = STATES.map(scan), [todo, doing, blocked, done] = all.map(x => x.good), bad = all.flatMap(x => x.bad);
    const out = [], line = t => `  ${t.id}  ${t.title}  [${t.area}]${t.for !== 'any' ? ` for ${t.for}` : ''}`;
    const left = t => unfinished(t) ? '\n       has unfinished changes, so its folder is closed to other tasks' : '';
    todo.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    if (bad.length) out.push('CANNOT READ', ...bad.map(b => `  ${b.where}: ${b.why}`), '');
    if (blocked.length) out.push('NEEDS YOU', ...blocked.map(t => `${line(t)}${left(t)}\n       ${t.body.split('NEEDS OWNER: ').at(-1).trim()}\n       reply: node tools/work.mjs answer ${t.id} "your answer"`), '');
    out.push(`IN PROGRESS (${doing.length})`, ...doing.map(t => { const h = (Date.now() - Date.parse(t.since)) / 36e5; return `${line(t)} by ${t.agent}${h > 3 ? `, ${h.toFixed(0)}h old, maybe abandoned: node tools/work.mjs release ${t.id} --agent owner` : ''}`; }), '');
    out.push(`TO DO (${todo.length})`, ...todo.map(t => line(t) + left(t)), '', `DONE: ${done.length}`);
    return out.join('\n');
  });
}

const COMMANDS = {
  claude: ['claude', ['-p', '--permission-mode', 'auto'], false],
  codex: ['codex', ['exec', '--approve-for-me', '-'], true],
  agy: ['agy', ['--mode', 'auto', '-p'], false],
};
function launch(agent, t, minutes) {
  const prompt = `You are running unattended as "${agent}" in this project. Follow AGENTS.md. Your task is already claimed: tasks/doing/${t.file}. Read it, complete it, and check the result. `
    + `When it is finished run: node tools/work.mjs done ${t.id} "what you did and how you checked it". `
    + `If only the owner can unblock it run: node tools/work.mjs block ${t.id} "your question". Nobody can answer you during this run, so do not stop to ask.`;
  const [cmd, args, shell] = COMMANDS[agent];
  return new Promise(resolve => {
    const viaStdin = agent !== 'agy';
    const p = spawn(cmd, viaStdin ? args : [...args, prompt], { cwd: ROOT, shell, stdio: [viaStdin ? 'pipe' : 'ignore', 'inherit', 'inherit'], env: { ...process.env, WORK_RUNNER: '1' } });
    if (viaStdin) { p.stdin.on('error', () => {}); p.stdin.end(prompt); }
    const timer = setTimeout(() => process.platform === 'win32' ? spawnSync('taskkill', ['/T', '/F', '/PID', String(p.pid)]) : p.kill(), minutes * 60_000);
    p.on('error', e => { clearTimeout(timer); resolve(`could not start: ${e.message}`); });
    p.on('exit', code => { clearTimeout(timer); resolve(`exit code ${code}`); });
  });
}
// Decides what happens to the task after the agent has stopped. Returns what to print, and whether to go on.
function settle(agent, t, result) {
  return locked(() => {
    const after = STATES.flatMap(list).find(x => x.id === t.id);
    if (!after || after.attempts !== t.attempts || (after.agent && after.agent !== agent)) return [`${t.id} was changed by somebody else (${result}). Stopping.`, false];
    if (after.state === 'done') return [`${t.id} is done`, true];
    if (after.state === 'blocked') {
      try { return [`${t.id} is blocked: ${commit(after, `${t.id}: ${t.title} (blocked)`)}`, true]; }
      catch (e) { return [`${t.id} is blocked, but the commit failed. Stopping.\n${e.message}`, false]; }
    }
    if (after.ready) {
      try { return [`${t.id} is done: ${close(after)}`, true]; }
      catch (e) { park(find(t.id, 'doing'), agent, `The work is finished, but it could not be committed. ${e.message}`); return [`${e.message}\nStopping.`, false]; }
    }
    // Usually a usage limit or a crash, or the agent gave the task back. Stop here so a broken setup cannot burn through the board.
    if (after.attempts >= MAX_ATTEMPTS) park(after, agent, `${agent} stopped ${after.attempts} times without finishing (${result}). Look at the log and decide what to change.`);
    else if (after.state === 'doing') giveBack(after, agent, `stopped without finishing (${result})`);
    return [`${agent} did not finish ${t.id} (${result}). Stopping.`, false];
  });
}
async function run(agent, o) {
  const max = whole(o, 'max', 5, 999), minutes = whole(o, 'minutes', 60, 1440);
  for (let n = 1; n <= max; n++) {
    const t = claim(agent, o.id);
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
  add "title" --area <path> [--goal "..."] [--done "..."] [--for claude|codex|agy] [--priority 1-3]
  next --agent <name> [--id 012]             claim a task (never one whose area is in use)
  done <id> "summary" --agent <name>         run checks, close and commit
  block <id> "question" --agent <name>       park it for the owner, then take another task
  answer <id> "answer"                       owner's reply, puts it back on the board
  release <id> ["why"] --agent <name>        give a task back
  run --agent <name> [--max 5] [--minutes 60] [--id 012]   work through tasks unattended

  <name> is claude, codex or agy. The owner can use "--agent owner" with done, block and release.`;
// For each command: how many texts it takes, and which options.
const USAGE = {
  status: [0], add: [1, 'area', 'goal', 'done', 'for', 'priority'], next: [0, 'agent', 'id'], done: [2, 'agent'],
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
    if (!rest[i].startsWith('--')) { pos.push(rest[i]); continue; }
    const [, name, , value] = rest[i].match(/^--([^=]*)(=([\s\S]*))?$/);
    if (!names.includes(name)) fail(`${cmd} has no option --${name}`);
    // A text that starts with two hyphens can be written as --goal="--text".
    o[name] = value ?? (rest[i + 1] === undefined || rest[i + 1].startsWith('--') ? fail(`--${name} needs a value`) : rest[++i]);
  }
  if (pos.length > texts) fail(`Too many texts for ${cmd}. Put quotes around a text with spaces.`);
  return [o, pos];
}
async function main([cmd, ...rest]) {
  if (!Object.hasOwn(USAGE, cmd ?? '')) { console.log(HELP); if (cmd) process.exitCode = 1; return; }
  const [o, pos] = parse(cmd, rest);
  const show = t => console.log(`${t.id} -> tasks/${t.state}/${t.file}`);
  switch (cmd) {
    case 'status': return console.log(status());
    case 'add': return show(add(pos[0], o));
    case 'next': { const t = claim(o.agent, o.id); return t ? show(t) : console.log('No task is available for this agent.'); }
    case 'done': return console.log(finish(pos[0], pos[1], o.agent));
    case 'block': return show(block(pos[0], pos[1], o.agent));
    case 'answer': return show(answer(pos[0], pos[1]));
    case 'release': return show(release(pos[0], pos[1], o.agent));
    case 'run': return run(o.agent, o);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
