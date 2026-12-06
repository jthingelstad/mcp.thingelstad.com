// Vendors the shared type, colours and sites list from ../shared (the one
// copy, thingelstad.com AGENTS.md "Shared type and colour"). --check fails
// when the vendored copy has drifted; it skips when ../shared is not there
// (CI checks out only this repo).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHARED = path.resolve(ROOT, '../shared');
const check = process.argv.includes('--check');
const FONTS = [
  'inter-latin-wght-normal.woff2',
  'inter-latin-ext-wght-normal.woff2',
  'inter-latin-wght-italic.woff2',
  'inter-latin-ext-wght-italic.woff2',
  'inter-tight-latin-wght-normal.woff2',
  'inter-tight-latin-ext-wght-normal.woff2',
  'OFL-Inter.txt',
  'OFL-InterTight.txt'
];
const files = [
  ['sites.json', 'site/sites.json'],
  ['tokens.css', 'site/tokens.css'],
  ...FONTS.map((name) => [`fonts/${name}`, `site/fonts/${name}`])
];

if (!fs.existsSync(SHARED)) {
  console.log('sites: ../shared is not here; nothing to compare');
  process.exit(0);
}
const stale = [];
for (const [from, to] of files) {
  const source = fs.readFileSync(path.join(SHARED, from));
  const target = path.join(ROOT, to);
  const current = fs.existsSync(target) ? fs.readFileSync(target) : null;
  if (current && Buffer.compare(source, current) === 0) continue;
  if (check) stale.push(to);
  else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
    console.log(`sites: wrote ${to}`);
  }
}
if (stale.length) {
  console.error(`sites: stale copies of ../shared: ${stale.join(', ')}. Run npm run sites:sync.`);
  process.exit(1);
}
