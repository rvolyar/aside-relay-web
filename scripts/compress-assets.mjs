import { readdir, readFile, writeFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { gzipSync } from 'node:zlib';

const assets = new URL('../web/dist/assets/', import.meta.url);
const textTypes = new Set(['.js', '.mjs', '.css', '.svg', '.webmanifest']);
let saved = 0;
let compressed = 0;

for (const entry of await readdir(assets, { withFileTypes: true })) {
  if (!entry.isFile() || !textTypes.has(extname(entry.name))) continue;
  const asset = new URL(encodeURIComponent(entry.name), assets);
  const original = await readFile(asset);
  if (original.length < 1024) continue;
  const gzip = gzipSync(original, { level: 9 });
  if (gzip.length >= original.length) continue;
  await writeFile(new URL(asset.href + '.gz'), gzip);
  saved += original.length - gzip.length;
  compressed += 1;
}

console.log(`Prepared ${compressed} gzip assets, saving ${Math.round(saved / 1024)} KiB when transferred.`);
