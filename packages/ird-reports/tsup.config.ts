import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'node22',
  // Keep node: prefixes; some built-ins (node:sqlite) exist only with the prefix.
  removeNodeProtocol: false,
});
