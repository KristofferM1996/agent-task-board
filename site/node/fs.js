// A file system in memory, with only the calls that work.mjs makes.
const files = new Map(), dirs = new Map([['/', 0]]);
const up = p => p.slice(0, p.lastIndexOf('/')) || '/';
const error = (code, p) => Object.assign(new Error(`${code}: ${p}`), { code });
const fs = {
  existsSync: p => files.has(p) || dirs.has(p),
  mkdirSync(p, o) {
    if (fs.existsSync(p)) { if (o?.recursive) return; throw error('EEXIST', p); }
    if (!dirs.has(up(p))) { if (!o?.recursive) throw error('ENOENT', p); fs.mkdirSync(up(p), o); }
    dirs.set(p, Date.now());
  },
  statSync(p) { if (!dirs.has(p)) throw error('ENOENT', p); return { mtimeMs: dirs.get(p) }; },
  readdirSync(p, o) {
    if (!dirs.has(p)) throw error('ENOENT', p);
    return [...files.keys(), ...dirs.keys()].filter(f => f !== '/' && up(f) === p).map(f => f.slice(f.lastIndexOf('/') + 1)).sort()
      .map(name => (o?.withFileTypes ? { name, isDirectory: () => dirs.has(`${p === '/' ? '' : p}/${name}`) } : name));
  },
  readFileSync(p) { if (!files.has(p)) throw error('ENOENT', p); return files.get(p); },
  writeFileSync(p, text) { if (!dirs.has(up(p))) throw error('ENOENT', p); files.set(p, String(text)); },
  renameSync(a, b) { files.set(b, fs.readFileSync(a)); files.delete(a); },
  rmSync(p) { for (const all of [files, dirs]) for (const f of [...all.keys()]) if (f === p || f.startsWith(`${p}/`)) all.delete(f); },
  clear() { files.clear(); dirs.clear(); dirs.set('/', 0); },
};
export default fs;
