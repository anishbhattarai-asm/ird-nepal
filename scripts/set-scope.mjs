// Renames the npm scope of every package in this repo, in package.json files, imports,
// configs and docs. The current scope is read from packages/cbms-core/package.json.
//
// Usage: node scripts/set-scope.mjs @your-org
// Then:  npm install   (relinks the workspaces under the new names)

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REFUSED = new Set(['@nepal', '@nepalpay']);
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);
const TEXT = /\.(ts|mts|cts|js|mjs|cjs|json|md|html)$/;

const root = fileURLToPath(new URL('..', import.meta.url));
const next = process.argv[2];
if (!next || !/^@[a-z0-9][a-z0-9._-]*$/.test(next)) {
  console.error('Usage: node scripts/set-scope.mjs @your-org');
  process.exit(2);
}
if (REFUSED.has(next)) {
  console.error(`${next} is not to be used for these packages.`);
  process.exit(2);
}

const coreName = JSON.parse(readFileSync(join(root, 'packages/cbms-core/package.json'), 'utf8')).name;
const current = coreName.split('/')[0];
if (current === next) {
  console.log(`Already ${next}.`);
  process.exit(0);
}

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!SKIP_DIRS.has(name)) yield* files(path);
    } else if (TEXT.test(name) && name !== 'package-lock.json') {
      yield path;
    }
  }
}

// Match the scope only where one of our package names starts: "@scope/cbms..." or "@scope/ird-reports".
const pattern = new RegExp(`${current.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(?=cbms|ird-reports)`, 'g');
let changed = 0;
for (const path of files(root)) {
  const before = readFileSync(path, 'utf8');
  const after = before.replace(pattern, `${next}/`);
  if (after !== before) {
    writeFileSync(path, after);
    changed++;
    console.log(`  ${relative(root, path)}`);
  }
}
console.log(`${current} -> ${next} in ${changed} files. Now run: npm install`);
