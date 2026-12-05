// Serveur statique du banc : public/ du projet (le vrai emu-frame.html, le vrai cœur FBNeo) et /__bench/ (harnais).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
export const PUBLIC_DIR = path.join(REPO_ROOT, 'public');
const HARNESS_DIR = path.resolve(HERE, '..', 'harness');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.zip': 'application/zip',
};

function resolveFile(pathname) {
  const p = decodeURIComponent(pathname);
  const [base, rel] = p.startsWith('/__bench/') ? [HARNESS_DIR, p.slice('/__bench/'.length)] : [PUBLIC_DIR, p];
  const file = path.resolve(base, `.${path.posix.normalize(`/${rel}`)}`);
  return file.startsWith(base + path.sep) ? file : null;
}

export function startServer(port) {
  const server = http.createServer((req, res) => {
    const file = resolveFile(new URL(req.url, 'http://x').pathname);
    if (!file) {
      res.writeHead(403).end();
      return;
    }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(file).pipe(res);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

export function romPath(rom) {
  return path.join(PUBLIC_DIR, 'roms', `${rom}.zip`);
}
