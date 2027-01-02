// Runs the real tools/work.mjs in the browser. Each command loads the file afresh, like starting it in a terminal.
import fs from './node/fs.js';

const response = await fetch('work.mjs');
if (!response.ok) throw new Error('work.mjs is missing');
const program = new Blob([await response.text()], { type: 'text/javascript' });

export const write = (file, text) => { const p = `/project/${file}`; fs.mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }); fs.writeFileSync(p, text); };
export const remove = file => fs.rmSync(`/project/${file}`);
export function taskFile(id) {
  for (const state of ['todo', 'doing', 'blocked', 'done']) {
    const folder = `/project/tasks/${state}`, name = fs.existsSync(folder) && fs.readdirSync(folder).find(f => f.startsWith(id));
    if (name) return { name: `tasks/${state}/${name}`, text: fs.readFileSync(`${folder}/${name}`) };
  }
}
// One command at a time, also when an answer arrives while an agent is asking the board.
let last = Promise.resolve();
function queue(job) { const result = last.then(job); last = result.catch(() => {}); return result; } // a failure must not stop the next one
export const command = (...args) => queue(() => start(args));
export const reset = () => queue(() => { fs.clear(); fs.mkdirSync('/project/tools', { recursive: true }); });
async function start(args) {
  const out = [], { log, error } = console, url = URL.createObjectURL(program);
  globalThis.process = { argv: ['node', '/project/tools/work.mjs', ...args], env: { WORK_ROOT: '/project' }, platform: 'browser', pid: 1, exitCode: 0 };
  console.log = console.error = text => out.push(text);
  try { await import(url); } finally { Object.assign(console, { log, error }); URL.revokeObjectURL(url); }
  return { ok: !globalThis.process.exitCode, out: out.join('\n') };
}
