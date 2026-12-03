import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nm = path.resolve(__dirname, '../node_modules');
const src = path.join(nm, 'eciesjs/node_modules/@noble/ciphers');
const dst = path.join(nm, '@ecies/ciphers/node_modules/@noble/ciphers');

if (fs.existsSync(src) && fs.existsSync(path.join(nm, '@ecies/ciphers'))) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, force: true });
  console.log('[fix-noble-ciphers] Nested @noble/ciphers@1.3.0 inside @ecies/ciphers');
}
