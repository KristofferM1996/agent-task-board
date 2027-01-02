import { Simulation, NAMES, QUESTION, overlap } from './sim.js';

const $ = id => document.getElementById(id), rooms = [...document.querySelectorAll('.room')];
const el = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
// Where an agent stands in each folder, and where it waits. In percent of the plan.
const SPOTS = { app: [15, 9.5], 'app/board': [23, 34], 'app/board/pieces': [10.5, 70], 'app/clock': [47.5, 20], server: [82, 47], 'server/games': [72.5, 25], 'server/login': [90, 25], docs: [82, 84] };
const WAIT = { claude: [10, 91.5], codex: [28, 91.5], agy: [48, 91.5] };
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
let runner, sim, run = 0, fast = false, playing = 0, answering = false; // `playing` is the run whose loop is active

const agents = Object.fromEntries(Object.entries(NAMES).map(([id, name]) => [id, $('agents').appendChild(el('div', { className: `agent ${id}`, textContent: name }))]));
function say(headline, detail = '', bad = false) { $('headline').textContent = headline; $('detail').textContent = detail; $('now').classList.toggle('bad', bad); }

function log(args, r) {
  const quoted = args.map(a => (/[\s.,?]/.test(a) ? `"${a}"` : a)).join(' ');
  $('log').append(el('b', { textContent: `node tools/work.mjs ${quoted}\n` }), el('span', { textContent: `${r.out}\n\n` }));
  $('log').scrollTop = $('log').scrollHeight;
}
// An earlier run that is still preparing or playing must not reach the board of the new one, so its commands never return.
const io = id => ({ ...runner, async command(...args) {
  const r = id === run && await runner.command(...args);
  if (id !== run) return new Promise(() => {});
  log(args, r); return r;
} });

function draw() {
  const busy = sim.busy();
  for (const room of rooms) {
    const here = busy.filter(a => a.task.area === room.dataset.area);
    if (here.length) { room.dataset.by = here[0].name; room.style.setProperty('--by', `var(--${here[0].name})`); } else { delete room.dataset.by; room.style.removeProperty('--by'); }
    room.classList.toggle('clash', here.some(a => busy.some(b => b !== a && overlap(a.task.area, b.task.area))));
  }
  for (const a of sim.agents) {
    const same = busy.filter(b => b.task === a.task), row = a.task ? same.indexOf(a) - (same.length - 1) / 2 : 0;
    const [x, y] = a.task ? SPOTS[a.task.area] : WAIT[a.name];
    agents[a.name].style.left = `${x}%`; agents[a.name].style.top = `${y + row * 8}%`;
  }
  const focused = document.activeElement?.dataset?.task; // the list is made again, so keep the place for people using a keyboard
  const groups = [['blocked', 'Needs you'], ['doing', 'In progress'], ['todo', 'To do'], ['done', 'Done']];
  $('tasks').replaceChildren(...groups.flatMap(([state, title]) => {
    const list = sim.tasks.filter(t => t.state === state);
    return list.length ? [el('h3', { textContent: `${title} (${list.length})` }), ...list.map(t => line(t, busy))] : [];
  }));
  if (focused) document.querySelector(`[data-task="${focused}"]`)?.focus({ preventScroll: true });
}
function line(t, busy) {
  const who = t.state === 'done' ? [] : busy.filter(a => a.task === t);
  const row = el(sim.board ? 'button' : 'div', { className: `task ${who[0]?.name || ''}` },
    el('i', { textContent: t.id }), el('span', { textContent: t.title }), el('em', { textContent: who.map(a => NAMES[a.name]).join(', ') || (sim.board && t.state === 'todo' && t.for ? `Only ${NAMES[t.for]}` : '') }), el('small', { textContent: `${t.area}/` }));
  row.dataset.task = t.id;
  if (sim.board) { row.title = 'Open the task file'; row.disabled = !runner; row.onclick = () => { const f = runner.taskFile(t.id); if (!f) return; $('file-name').textContent = f.name; $('file-text').textContent = f.text; $('file').showModal(); }; }
  return row;
}

function tell(e) {
  const name = NAMES[e.agent], t = e.task;
  switch (e.type) {
    case 'claim': return say(`${name} takes task ${t.id}: ${t.title}.`, e.blocker ? `The board skipped ${e.skipped.id}, because ${NAMES[e.blocker]} is working in an overlapping folder.` : sim.board ? `The ${t.area} folder is now closed to the others.` : 'Nobody else knows.');
    case 'collision': return say(`${name} walks in on ${e.others.map(o => NAMES[o]).join(' and ')}.`, `${name} starts on ${t.id}: ${t.title}. They can now overwrite each other's work.`, true);
    case 'done': return say(`${name} finishes task ${t.id}.`, sim.board ? 'The folder is open again.' : '');
    case 'twice': return say(`${name} finishes task ${t.id} again.`, 'Somebody else had already done it, so the work was wasted.', true);
    case 'failed': return say(`Not done yet, ${name}.`, `The tests for ${t.area} failed, so the board refuses to close task ${t.id}. ${name} must fix it first.`, true);
    case 'question': return say(`${name} has a question for you.`, 'The task is parked, and the others keep working. You can answer when you want.');
    case 'answer': return say('Your answer is saved in the task.', `${NAMES[t.for]} can now go on.`);
    case 'none': return say(`${name} waits.`, sim.tasks.some(x => x.state === 'todo') ? 'Every task left is in a folder somebody is using, or is meant for another agent.' : 'There are no more tasks to take.');
  }
}

const pause = id => new Promise(done => { const end = performance.now() + (sim.board ? 1250 : 900); (function wait() { if (fast || id !== run || performance.now() >= end) done(); else setTimeout(wait, 40); })(); });
async function play(id) {
  playing = id; $('skip').hidden = fast;
  for (;;) {
    const e = await sim.step();
    if (id !== run) return;
    if (!e) break;
    draw(); tell(e); $('question').hidden = !sim.question || answering;
    if (!(fast && e.type === 'none')) await pause(id);
    if (id !== run) return;
  }
  playing = 0;
  if (sim.question) { fast = false; $('skip').hidden = true; say(QUESTION, 'Everything else is done. Codex is waiting for your answer.'); return; }
  if (sim.finished) finish();
}
function finish() {
  const { collisions: c, twice, board } = sim;
  $('skip').hidden = true; $('start').hidden = false; $('start').textContent = 'Start again';
  say('All eight tasks are done.', board ? 'Press a task to read its file, with the question and your answer in 005.' : '');
  $('numbers').replaceChildren(...[[c, 'times two agents worked in overlapping folders'], [twice, twice === 1 ? 'task was done again' : 'times a finished task was done again']]
    .map(([n, text]) => el('div', {}, el('dt', { textContent: text }), el('dd', { textContent: n }))));
  $('verdict').textContent = board ? 'Every agent had its own task and its own folder the whole time. The board also refused to close a task with failing tests, and saved one question for you.'
    : 'Nobody did anything wrong. They just could not see each other. The choices are random, so a new run gives other numbers.';
  $('other').textContent = board ? 'Now try it without the board' : 'Now try it with the board';
  $('result').hidden = false;
}
async function prepare() {
  const board = document.querySelector('[name=mode]:checked').value === 'with', id = ++run;
  fast = answering = false; $('log').replaceChildren(); $('result').hidden = $('question').hidden = $('skip').hidden = true;
  $('start').hidden = false; $('start').disabled = true; $('start').textContent = 'Start the agents';
  $('commands').hidden = !board;
  if (board) await runner.reset();
  if (id !== run) return false;
  const next = new Simulation(io(id), { board });
  await next.setup(); if (id !== run) return false;
  sim = next; draw(); $('start').disabled = false;
  say('Each room is a folder in the project.', board ? 'A folder inside another folder is a room inside a room. Press Start to let the agents in.' : 'Now each agent picks an unfinished task by itself. Press Start to let them in.');
  return true;
}
async function start() {
  if (sim.finished && !await prepare()) return;
  $('start').hidden = true;
  if (innerWidth < 901) $('plan').scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
  play(run);
}
$('start').onclick = start;
$('skip').onclick = () => { fast = true; $('skip').hidden = true; };
$('other').onclick = async () => {
  document.querySelector(`[value=${sim.board ? 'without' : 'with'}]`).checked = true;
  if (!await prepare()) return;
  if (innerWidth > 900) document.querySelector('.controls').scrollIntoView({ behavior: calm ? 'auto' : 'smooth' }); start();
};
for (const input of document.querySelectorAll('[name=mode]')) input.onchange = prepare;
$('question').onsubmit = async e => {
  e.preventDefault(); $('question').hidden = true;
  if (answering || !sim.question) return;
  answering = true;
  const id = run, event = await sim.answer(e.submitter.value);
  if (id !== run) return;
  answering = false; draw(); tell(event);
  // The loop goes on by itself if it is still active. Only start it again when it had stopped to wait for the answer.
  if (playing !== id) { playing = id; await pause(id); if (id === run) play(id); }
};

try { runner = await import('./run.js'); await prepare(); }
catch (error) { console.error(error); say('The program could not start in this browser.', 'Try a newer version of Chrome, Edge, Firefox or Safari. The code and a picture are on GitHub.', true); }
