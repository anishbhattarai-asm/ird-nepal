// A config module like the one an app would write, for the CLI tests.
import { memoryAdapter } from '@cbms-local/cbms-adapters/memory';

export default async function config() {
  return {
    env: 'sandbox',
    baseUrl: process.env.FIXTURE_CBMS_URL,
    storage: memoryAdapter(),
    credentials: { username: 'Test_CBMS', password: 'test@321', sellerPan: '999999999' },
  };
}

export function close() {
  globalThis.__fixtureClosed = (globalThis.__fixtureClosed ?? 0) + 1;
}
