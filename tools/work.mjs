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

// mkdir is atomic, so only one process can hold the lock at a time.
function locked(fn) {
  const lock = path.join(ROOT, 'tasks', '.lock');
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) { fs.rmdirSync(lock); continue; } } catch {}
      if (i > 400) fail('The board is locked. If no agent is running, delete tasks/.lock');
      sleep(25);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch {} }
}

function read(state, file) {
  const text = fs.readFileSync(path.join(dir(state), file), 'utf8').replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/) || fail(`Bad header in tasks/${state}/${file}`);
  const t = { state, file, body: m[2] };
  for (const line of m[1].split('\n')) { const i = line.indexOf(':'); if (i > 0) t[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  t.id = file.slice(0, 3); t.for ||= 'any'; t.priority = Number(t.priority) || 2; t.attempts = Number(t.attempts) || 0;
  return t;
}
// Call this only while holding the lock. Otherwise another agent may move a file, or be halfway through writing it.
const list = s => fs.readdirSync(dir(s)).filter(f => /^\d{3}-.*\.md$/.test(f)).sort().map(f => read(s, f));
function save(t, state = t.state) {
  const keys = ['title', 'area', 'for', 'priority', 'attempts', 'agent', 'since'];
  const head = keys.filter(k => t[k] !== undefined && t[k] !== '').map(k => `${k}: ${t[k]}`).join('\n');
  fs.writeFileSync(path.join(dir(t.state), t.file), `---\n${head}\n---\n${t.body}`);
  if (state !== t.state) { fs.renameSync(path.join(dir(t.state), t.file), path.join(dir(state), t.file)); t.state = state; }
  return t;
}
function find(id, ...states) {
  const want = String(id ?? '').padStart(3, '0');
  return states.flatMap(list).find(t => t.id === want) || fail(`No task ${want} in ${states.join('/')}`);
}
const note = (t, who, msg) => { t.body = `${t.body.trimEnd()}\n\n**${now()} ${who}:** ${msg}\n`; };

export function area(a) {
  const n = path.posix.normalize(String(a || '').replace(/\\/g, '/')).replace(/\/+$/, '');
  if (!a || n.startsWith('..') || n.startsWith('/') || /^[a-z]:/i.test(n)) fail(`Area must be a path inside the project, got "${a}"`);
  return n;
}
export const overlaps = (a, b) => a === '.' || b === '.' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

function add(title, o) {
  if (!title) fail('Give the task a title');
  const who = o.for || 'any';
  if (who !== 'any' && !AGENTS.includes(who)) fail(`--for must be any, ${AGENTS.join(', ')}`);
  const where = area(o.area);
  return locked(() => {
    const id = String(Math.max(0, ...STATES.flatMap(s => fs.readdirSync(dir(s))).map(f => parseInt(f) || 0)) + 1).padStart(3, '0');
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'task';
    const body = `\n## Goal\n${o.goal || title}\n\n## Done when\n${o.done || '- The goal is met and checked.'}\n\n## Log\n`;
    return save({ state: 'todo', file: `${id}-${slug}.md`, id, title: title.replace(/\s+/g, ' '), area: where, for: who, priority: Number(o.priority) || 2, attempts: 0, body });
  });
}
function claim(agent, id) {
  if (!AGENTS.includes(agent)) fail(`--agent must be ${AGENTS.join(', ')}`);
  return locked(() => {
    const busy = list('doing');
    const free = list('todo').filter(t => (id ? t.id === String(id).padStart(3, '0') : ['any', agent].includes(t.for)) && !busy.some(b => overlaps(b.area, t.area)))
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    if (!free.length) return null;
    return save({ ...free[0], agent, since: now(), attempts: free[0].attempts + 1 }, 'doing');
  });
}

// Runs the "check" script of the package.json closest to the task's area.
function check(t) {
  let d = path.join(ROOT, t.area);
  while (!fs.existsSync(path.join(d, 'package.json'))) { if (path.resolve(d) === ROOT) return; d = path.dirname(d); }
  if (!JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).scripts?.check) return;
  const r = spawnSync('npm run check', { cwd: d, shell: true, encoding: 'utf8', timeout: 600_000 });
  if (r.status !== 0) fail(`Checks failed in ${path.relative(ROOT, d) || '.'}, so the task is not done:\n${(r.stdout + r.stderr).slice(-3000)}`);
}
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
// Commits only this task's area and the board, so other agents' unfinished work is left alone.
function commit(t, message) {
  if (!fs.existsSync(path.join(ROOT, '.git'))) return 'no git repository, nothing committed';
  return locked(() => commitNow(t, message)); // git allows one commit at a time
}
function commitNow(t, message) {
  const paths = [t.area, 'tasks'].filter(p => fs.existsSync(path.join(ROOT, p)) || git('ls-files', '--', p).trim());
  git('add', '-A', '--', ...paths);
  if (!git('diff', '--cached', '--name-only', '--', ...paths).trim()) return 'nothing to commit';
  const by = t.agent === 'claude' ? '\n\nCo-Authored-By: Claude <noreply@anthropic.com>' : `\n\nWorked-by: ${t.agent || 'owner'}`;
  git('commit', '-q', '-m', `${message}${by}`, '--', ...paths);
  return 'committed ' + git('rev-parse', '--short', 'HEAD').trim();
}
function finish(id, summary) {
  if (!summary) fail('Say in one or two sentences what was done and how it was checked');
  check(locked(() => find(id, 'doing')));
  // The checks can take minutes, so read the task again. It may have been given back in the meantime.
  const t = locked(() => { const t = find(id, 'doing'); note(t, t.agent, summary); return save(t, 'done'); });
  // The runner commits afterwards: Codex cannot write to .git from inside its sandbox.
  return process.env.WORK_RUNNER ? 'done, the runner will commit' : commit(t, `${t.id}: ${t.title}`);
}
const block = (id, q) => q ? locked(() => { const t = find(id, 'doing', 'todo'); note(t, t.agent || 'agent', `NEEDS OWNER: ${q}`); return save(t, 'blocked'); }) : fail('Write the question for the owner');
const answer = (id, a) => a ? locked(() => { const t = find(id, 'blocked'); note(t, 'owner', a); t.attempts = 0; t.agent = t.since = ''; return save(t, 'todo'); }) : fail('Write the answer');
const release = (id, why = 'released') => locked(() => { const t = find(id, 'doing'); note(t, t.agent, why); t.agent = t.since = ''; return save(t, 'todo'); });

function status() {
  const out = [], line = t => `  ${t.id}  ${t.title}  [${t.area}]${t.for !== 'any' ? ` for ${t.for}` : ''}`;
  const [blocked, doing, todo, done] = locked(() => ['blocked', 'doing', 'todo', 'done'].map(list));
  todo.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  if (blocked.length) out.push('NEEDS YOU', ...blocked.map(t => `${line(t)}\n       ${t.body.split('NEEDS OWNER: ').at(-1).trim()}\n       reply: npm run answer -- ${t.id} "your answer"`), '');
  out.push(`IN PROGRESS (${doing.length})`, ...doing.map(t => { const h = (Date.now() - Date.parse(t.since)) / 36e5; return `${line(t)} by ${t.agent}${h > 3 ? `, ${h.toFixed(0)}h old, maybe abandoned: node tools/work.mjs release ${t.id}` : ''}`; }), '');
  out.push(`TO DO (${todo.length})`, ...todo.map(line), '', `DONE: ${done.length}`);
  return out.join('\n');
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
async function run(agent, o) {
  const max = Number(o.max) || 5, minutes = Number(o.minutes) || 60;
  for (let n = 1; n <= max; n++) {
    const t = claim(agent, o.id);
    if (!t) return console.log(n === 1 ? 'No task is available for this agent.' : 'No more tasks available.');
    console.log(`\n=== ${agent} starts ${t.id}: ${t.title} (${n} of at most ${max})\n`);
    const result = await launch(agent, t, minutes);
    const after = locked(() => STATES.flatMap(list).find(x => x.id === t.id));
    if (after?.state === 'doing') {
      // Usually a usage limit or a crash. Stop here so a broken setup cannot burn through the board.
      if (after.attempts >= MAX_ATTEMPTS) block(t.id, `${agent} stopped ${after.attempts} times without finishing (${result}). Look at the log and decide what to change.`);
      else release(t.id, `stopped without finishing (${result})`);
      console.log(`\n=== ${agent} did not finish ${t.id} (${result}). Stopping.`);
      process.exitCode = 1; return;
    }
    console.log(`\n=== ${t.id} is ${after?.state}: ${commit({ ...after, agent }, `${t.id}: ${t.title}${after?.state === 'done' ? '' : ` (${after?.state})`}`)}`);
    if (o.id) return;
  }
}

const HELP = `node tools/work.mjs <command>
  status                                     what is happening, and what needs the owner
  add "title" --area <path> [--goal "..."] [--done "..."] [--for claude|codex|agy] [--priority 1-3]
  next --agent <name> [--id 012]             claim a task (never one whose area is in use)
  done <id> "summary"                        run checks, close and commit
  block <id> "question"                      park it for the owner, then take another task
  answer <id> "answer"                       owner's reply, puts it back on the board
  release <id> ["why"]                       give a task back
  run --agent <name> [--max 5] [--minutes 60] [--id 012]   work through tasks unattended`;
async function main([cmd, ...rest]) {
  const o = {}, pos = [];
  for (let i = 0; i < rest.length; i++) rest[i].startsWith('--') ? o[rest[i].slice(2)] = rest[++i] ?? fail(`${rest[i - 1]} needs a value`) : pos.push(rest[i]);
  const show = t => console.log(`${t.id} -> tasks/${t.state}/${t.file}`);
  switch (cmd) {
    case 'status': return console.log(status());
    case 'add': return show(add(pos[0], o));
    case 'next': { const t = claim(o.agent, o.id); return t ? show(t) : console.log('No task is available for this agent.'); }
    case 'done': return console.log(finish(pos[0], pos[1]));
    case 'block': return show(block(pos[0], pos[1]));
    case 'answer': return show(answer(pos[0], pos[1]));
    case 'release': return show(release(pos[0], pos[1]));
    case 'run': AGENTS.includes(o.agent) || fail(`--agent must be ${AGENTS.join(', ')}`); return run(o.agent, o);
    default: console.log(HELP); if (cmd) process.exitCode = 1;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
