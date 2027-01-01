import fs from './fs.js';
// The browser cannot start programs. The only one the demo needs is the check in app/clock: does the file "broken" exist?
export const spawnSync = (command, { cwd }) => fs.existsSync(`${cwd}/broken`)
  ? { status: 1, stdout: 'The clock shows the wrong time.\n', stderr: '' } : { status: 0, stdout: '', stderr: '' };
const missing = () => { throw new Error('Not available in the browser'); };
export const spawn = missing, execFileSync = missing;
