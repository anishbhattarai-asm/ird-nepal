import { describe, it } from 'vitest';
import { storageConformance } from '../src/conformance.js';
import { memoryAdapter } from '../src/memory.js';

describe('memory adapter conformance', () => {
  for (const c of storageConformance(() => memoryAdapter())) it(c.name, c.run);
});
