// Starts vitest with an uppercase drive letter on Windows. `npm test` runs through this.
//
// A shell can hand Node a working directory like c:\repo instead of C:\repo. Vitest then starts
// its test workers from c:\...\vitest\dist\workers while it loads test files as C:/..., so each
// worker gets two copies of vitest and every file fails with "Vitest failed to find the runner".
// Fixing the case of the working directory and of vitest's own path before vitest loads avoids it.
// Arguments pass straight through: node scripts/vitest.mjs run packages/cbms-core

import { fileURLToPath, pathToFileURL } from 'node:url';

const upperDrive = (path) => path.replace(/^[a-z](?=:)/, (d) => d.toUpperCase());

process.chdir(upperDrive(process.cwd()));
const cli = upperDrive(fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url)));
await import(pathToFileURL(cli).href);
