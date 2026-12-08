import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// The npm scope is read from cbms-core, so `scripts/set-scope.mjs` never has to edit this file.
const scope: string = JSON.parse(readFileSync(here('./packages/cbms-core/package.json'), 'utf8')).name.split('/')[0];

// Tests import sibling packages from source, so no build is needed before `npm test`.
const entries: [string, string][] = [
  ['cbms-core', 'cbms-core/src/index.ts'],
  ['cbms-client', 'cbms-client/src/index.ts'],
  ['cbms-mock-server', 'cbms-mock-server/src/index.ts'],
  ['cbms-adapters/memory', 'cbms-adapters/src/memory.ts'],
  ['cbms-adapters/mongodb', 'cbms-adapters/src/mongodb.ts'],
  ['cbms-adapters/sql', 'cbms-adapters/src/sql-shared.ts'],
  ['cbms-adapter-sqlite', 'cbms-adapter-sqlite/src/index.ts'],
  ['cbms-adapters/postgres', 'cbms-adapters/src/postgres.ts'],
  ['cbms-adapters/conformance', 'cbms-adapters/src/conformance.ts'],
  ['cbms-sync', 'cbms-sync/src/index.ts'],
  ['cbms-cli', 'cbms-cli/src/index.ts'],
  ['ird-reports', 'ird-reports/src/index.ts'],
  ['cbms', 'cbms/src/index.ts'],
];

export default defineConfig({
  resolve: {
    alias: entries.map(([name, file]) => ({
      find: new RegExp(`^${scope}/${name}$`),
      replacement: here(`./packages/${file}`),
    })),
  },
  test: {
    include: ['packages/*/tests/**/*.test.ts', 'examples/*/tests/**/*.test.ts'],
    setupFiles: ['./vitest.setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
