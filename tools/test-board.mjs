// A board in its own temporary folder, used by the tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'work.mjs');
// A temporary folder that is deleted after the test `t`. Windows can need a moment before the last program has let go of it.
export function folder(t) {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'work-'));
  t.after(() => fs.rmSync(made, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return made;
}
export function board(t, { repo, inside = '.' } = {}) {
  const top = folder(t), root = path.join(top, inside);
  fs.mkdirSync(root, { recursive: true });
  // Windows can call the variable "Path". Two variants at once would hide the pretend agents in "bin".
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  Object.assign(env, { WORK_ROOT: root, WORK_RUNNER: '', WORK_CLI: cli, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH });
  const git = (...a) => execFileSync('git', a, { cwd: top, encoding: 'utf8', stdio: 'pipe' });
  if (repo) { git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@example.com'); git('config', 'core.autocrlf', 'false'); }
  const write = (file, text) => { const p = path.join(root, file); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, { mode: 0o755 }); };
  const files = s => fs.readdirSync(path.join(root, 'tasks', s));
  return {
    root, env, git, write, files,
    go: (...a) => new Promise(r => execFile(process.execPath, [cli, ...a], { env }, (e, out, err) => r({ ok: !e, out: out + err }))),
    check: (folder, command) => write(`${folder}/package.json`, JSON.stringify({ scripts: { check: command } })),
    edit: (s, change) => { const p = path.join(root, 'tasks', s, files(s)[0]); fs.writeFileSync(p, change(fs.readFileSync(p, 'utf8'))); },
    text: s => fs.readFileSync(path.join(root, 'tasks', s, files(s)[0]), 'utf8'),
  };
}
