// Shows the demo page on this computer: npm run demo
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', woff2: 'font/woff2' };
const root = new URL('../', import.meta.url);
http.createServer((request, response) => {
  const name = new URL(request.url, 'http://localhost').pathname.slice(1) || 'index.html';
  // GitHub Actions copies work.mjs into the page. Here it is read where it is.
  const file = fileURLToPath(new URL(name === 'work.mjs' ? 'tools/work.mjs' : `site/${name}`, root));
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return response.writeHead(404).end();
  response.writeHead(200, { 'content-type': TYPES[file.split('.').pop()] || 'text/plain', 'cache-control': 'no-store' }).end(fs.readFileSync(file));
}).listen(8127, '127.0.0.1', () => console.log('http://localhost:8127/'));
