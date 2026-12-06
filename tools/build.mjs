// Builds the Web Function's code: src/index.mjs bundled to index.js, the
// site/ folder beside it, and a package.json that makes it ESM, zipped into
// dist/app.zip. Prints the zip's SHA-256, which names it in the code bucket.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { makeZip } from './zip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');

function files(folder, prefix = '') {
  return fs
    .readdirSync(folder, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const full = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`symlink in site/: ${entry.name}`);
      if (entry.isDirectory()) return files(full, `${prefix}${entry.name}/`);
      return entry.name.startsWith('.') ? [] : [[`${prefix}${entry.name}`, full]];
    });
}

export async function buildApp() {
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });
  const out = await build({
    entryPoints: [path.join(ROOT, 'src/index.mjs')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    write: false,
    legalComments: 'none',
    // Bundled CommonJS (the AWS SDK's) still calls require.
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"
    }
  });
  const bundle = Buffer.from(out.outputFiles[0].contents);
  const entries = [
    { name: 'index.js', data: bundle },
    { name: 'package.json', data: Buffer.from('{"type":"module"}\n') },
    ...files(path.join(ROOT, 'site')).map(([name, full]) => ({ name: `site/${name}`, data: fs.readFileSync(full) }))
  ];
  const zip = makeZip(entries);
  const sha256 = crypto.createHash('sha256').update(zip).digest('hex');
  fs.writeFileSync(path.join(DIST, 'app.zip'), zip);
  // The unzipped tree too, for a local smoke run of exactly what ships.
  fs.mkdirSync(path.join(DIST, 'app'), { recursive: true });
  for (const { name, data } of entries) {
    fs.mkdirSync(path.dirname(path.join(DIST, 'app', name)), { recursive: true });
    fs.writeFileSync(path.join(DIST, 'app', name), data);
  }
  return { sha256, bytes: zip.length, path: path.join(DIST, 'app.zip') };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await buildApp();
  console.log(`dist/app.zip ${result.bytes} bytes sha256 ${result.sha256}`);
}
