// Shows the demo page on this computer: npm run demo. Another port: PORT=9000 npm run demo
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const utf8 = '; charset=utf-8';
const TYPES = { html: 'text/html' + utf8, js: 'text/javascript' + utf8, mjs: 'text/javascript' + utf8, css: 'text/css' + utf8, svg: 'image/svg+xml' + utf8, png: 'image/png', woff2: 'font/woff2' };
const tools = path.dirname(fileURLToPath(import.meta.url)), site = path.join(tools, '../site'), port = Number(process.env.PORT || 8127);
function find(url) {
  const name = decodeURIComponent(new URL(url, 'http://localhost').pathname).slice(1) || 'index.html';
  // GitHub Actions copies work.mjs into the page. Here it is read where it is.
  if (name === 'work.mjs') return path.join(tools, name);
  const file = path.resolve(site, name), inside = path.relative(site, file);
  if (name.includes('\0') || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw new Error('Outside the page');
  return file;
}
const server = http.createServer((request, response) => {
  let file;
  try { file = find(request.url); } catch { return response.writeHead(400).end(); }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return response.writeHead(404).end();
  response.writeHead(200, { 'content-type': TYPES[file.split('.').pop()] || 'text/plain' + utf8, 'cache-control': 'no-store' }).end(fs.readFileSync(file));
});
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Choose another one with the PORT variable.` : e.message); process.exitCode = 1; });
if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error(`PORT must be a number from 0 to 65535, got "${process.env.PORT}"`); process.exitCode = 1; }
else server.listen(port, '127.0.0.1', () => console.log(`http://localhost:${server.address().port}/`));
