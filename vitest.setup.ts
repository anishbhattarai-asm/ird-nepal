// Runs in every test worker before any test file.
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';

// Run the suite as if the server were somewhere else: CBMS_TEST_TZ=America/New_York npm test
// (Assigning TZ at runtime works on Windows too, where a TZ variable set before start is ignored.)
if (process.env.CBMS_TEST_TZ) process.env.TZ = process.env.CBMS_TEST_TZ;

// The IRD guard. No test may reach an IRD server, so three layers refuse any ird.gov.np host
// unless CBMS_ALLOW_IRD=1 is set explicitly:
//  1. the CBMS client refuses the URL before it builds a request (CBMS_IRD_GUARD=1);
//  2. fetch refuses the URL, for code that bypasses the client;
//  3. DNS lookups refuse the host name, for anything else that opens a socket.
process.env.CBMS_IRD_GUARD = '1';

const blocked = (target: string) => target.toLowerCase().includes('ird.gov.np') && process.env.CBMS_ALLOW_IRD !== '1';
const refusal = (target: string) =>
  new Error(`IRD guard: tests must not contact ${target}. Use the mock server (set CBMS_ALLOW_IRD=1 only on purpose).`);

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (blocked(url)) return Promise.reject(refusal(url));
  return realFetch(input, init);
};

const realLookup = dns.lookup;
dns.lookup = ((hostname: string, ...rest: unknown[]) => {
  if (blocked(hostname)) {
    const callback = rest[rest.length - 1] as (error: Error) => void;
    process.nextTick(() => callback(refusal(hostname)));
    return;
  }
  return (realLookup as (...args: unknown[]) => unknown)(hostname, ...rest);
}) as typeof dns.lookup;

const realPromiseLookup = dns.promises.lookup;
dns.promises.lookup = ((hostname: string, ...rest: unknown[]) =>
  blocked(hostname)
    ? Promise.reject(refusal(hostname))
    : (realPromiseLookup as (...args: unknown[]) => Promise<unknown>)(hostname, ...rest)) as typeof dns.promises.lookup;

syncBuiltinESMExports();
