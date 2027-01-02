// Three pretend agents and eight tasks. The agents only wait, ask the board and report back.
// `io.command` runs work.mjs: in the browser through run.js, and in the tests through Node.
export const AGENTS = ['claude', 'codex', 'agy'];
export const NAMES = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
export const TASKS = [
  { title: 'Show the chess board', area: 'app/board', time: 5 },
  { title: 'Add a chess clock', area: 'app/clock', time: 3 },
  { title: 'Use new colours everywhere', area: 'app', time: 3 },
  { title: 'Save finished games', area: 'server/games', time: 4 },
  { title: 'Write the user guide', area: 'docs', time: 3, for: 'codex' },
  { title: 'Log in with email', area: 'server/login', time: 4 },
  { title: 'Draw the pieces', area: 'app/board/pieces', time: 3 },
  { title: 'Make the server faster', area: 'server', time: 3 },
];
export const QUESTION = 'Should the guide be in Norwegian or English?';
const CHECK = 'node -e "process.exit(require(\'fs\').existsSync(\'broken\') ? 1 : 0)"';
// The same rule as in work.mjs. The page also needs it when the board is off.
const inside = (a, b) => b === '.' || a === b || a.startsWith(`${b}/`);
export const overlap = (a, b) => { [a, b] = [a.toLowerCase(), b.toLowerCase()]; return inside(a, b) || inside(b, a); };

export class Simulation {
  constructor(io, { board = true, random = Math.random } = {}) {
    Object.assign(this, { io, board, random, clock: 0, collisions: 0, twice: 0, answered: false });
    this.tasks = TASKS.map((t, i) => ({ ...t, id: String(i + 1).padStart(3, '0'), state: 'todo' }));
    this.agents = AGENTS.map((name, i) => ({ name, task: null, at: i / 10 }));
  }
  async setup() {
    if (!this.board) return;
    this.io.write('app/clock/package.json', JSON.stringify({ scripts: { check: CHECK } }));
    this.io.write('app/clock/broken', '');
    for (const t of this.tasks) await this.io.command('add', t.title, '--area', t.area, ...(t.for ? ['--for', t.for] : []));
  }
  get finished() { return this.tasks.every(t => t.state === 'done') && this.agents.every(a => !a.task); }
  get question() { return this.tasks.find(t => t.state === 'blocked'); }
  busy(except) { return this.agents.filter(a => a.task && a.name !== except); }
  wake() { if (this.tasks.some(t => t.state === 'todo')) for (const a of this.agents) if (!a.task) a.at = Math.min(a.at, this.clock + 0.1); }

  // Goes to the next thing that happens. Returns null when nothing more can happen without the owner.
  async step() {
    const a = this.agents.reduce((x, y) => (y.at < x.at ? y : x));
    if (a.at === Infinity) return null;
    this.clock = a.at;
    return a.task ? this.finish(a) : this.claim(a);
  }
  start(a, task) {
    a.task = task; task.state = 'doing';
    a.at = this.clock + (task.for && this.board && !this.answered ? 1 : task.time);
    const others = this.busy(a.name).filter(b => overlap(b.task.area, task.area));
    this.collisions += others.length;
    return { type: others.length ? 'collision' : 'claim', agent: a.name, task, others: others.map(b => b.name) };
  }
  async claim(a) {
    if (!this.board) {
      const open = this.tasks.filter(t => t.state !== 'done');
      if (!open.length) { a.at = Infinity; return { type: 'none', agent: a.name }; }
      return this.start(a, open[Math.floor(this.random() * open.length)]);
    }
    const r = await this.io.command('next', '--agent', a.name);
    const task = this.tasks.find(t => r.out.startsWith(`${t.id} ->`));
    if (!task) { a.at = Infinity; return { type: 'none', agent: a.name }; }
    // The first task that was passed over, because another agent is in the same folder.
    const skipped = this.tasks.find(t => t.state === 'todo' && t.id < task.id && this.busy().some(b => overlap(b.task.area, t.area)));
    return { ...this.start(a, task), skipped, blocker: skipped && this.busy(a.name).find(b => overlap(b.task.area, skipped.area))?.name };
  }
  async finish(a) {
    const task = a.task;
    if (this.board) {
      if (task.for && !this.answered) {
        await this.io.command('block', task.id, `${QUESTION} I recommend English.`, '--agent', a.name);
        task.state = 'blocked'; a.task = null; a.at = this.clock + 0.5;
        return { type: 'question', agent: a.name, task };
      }
      const r = await this.io.command('done', task.id, 'Finished, and tried by hand.', '--agent', a.name);
      if (!r.ok) {
        this.io.remove('app/clock/broken'); a.at = this.clock + 2;
        return { type: 'failed', agent: a.name, task };
      }
    }
    const again = task.state === 'done';
    if (again) this.twice++;
    task.state = 'done'; a.task = null; a.at = this.clock + 0.5;
    this.wake();
    return { type: again ? 'twice' : 'done', agent: a.name, task };
  }
  async answer(text) {
    const task = this.question;
    await this.io.command('answer', task.id, text);
    task.state = 'todo'; this.answered = true; this.wake();
    return { type: 'answer', task, text };
  }
}
