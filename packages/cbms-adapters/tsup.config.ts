import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/memory.ts', 'src/mongodb.ts', 'src/sqlite.ts', 'src/postgres.ts', 'src/conformance.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'node22',
  // Keep node: prefixes; some built-ins (node:sqlite) exist only with the prefix.
  removeNodeProtocol: false,
  external: ['mongodb', 'pg', 'node:sqlite'],
});
