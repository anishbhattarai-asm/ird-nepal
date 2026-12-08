import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/memory.ts', 'src/mongodb.ts', 'src/conformance.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'node22',
  external: ['mongodb'],
});
