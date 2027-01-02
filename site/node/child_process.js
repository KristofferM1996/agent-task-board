import fs from './fs.js';
// The browser cannot start programs. The only one the demo needs is the check in app/clock: does the file "broken" exist?
export function spawn(command, args, { cwd }) {
  const broken = fs.existsSync(`${cwd}/broken`), on = {};
  const output = { setEncoding() {}, on(event, tell) { if (broken) queueMicrotask(() => tell('The clock shows the wrong time.\n')); } };
  setTimeout(() => on.close(broken ? 1 : 0, null));
  return { pid: 2, stdout: output, stderr: { setEncoding() {}, on() {} }, on(event, tell) { on[event] = tell; } };
}
const missing = () => { throw new Error('Not available in the browser'); };
export const spawnSync = missing, execFileSync = missing;
