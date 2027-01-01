// The parts of Node's path module that work.mjs uses, for paths with forward slashes.
function normalize(p) {
  const out = [], root = p.startsWith('/');
  for (const part of p.split('/')) {
    if (part === '..' && out.length && out.at(-1) !== '..') out.pop();
    else if (part === '..' ? !root : part && part !== '.') out.push(part);
  }
  return (root ? '/' : '') + out.join('/') + (p.endsWith('/') && out.length ? '/' : '') || '.';
}
const join = (...a) => normalize(a.filter(Boolean).join('/'));
const resolve = (...a) => { let p = ''; for (const x of a) p = x.startsWith('/') ? x : `${p}/${x}`; return normalize(`/${p}`).replace(/(.)\/$/, '$1'); };
const dirname = p => p.slice(0, p.lastIndexOf('/')) || '/';
const relative = (a, b) => b === a ? '' : b.slice(a.length + 1);
export default { join, resolve, dirname, relative, posix: { normalize } };
