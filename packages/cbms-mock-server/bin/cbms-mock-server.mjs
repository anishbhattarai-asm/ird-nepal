#!/usr/bin/env node
// Runs a fake IRD CBMS server for local development.
// Usage: cbms-mock-server [--port 8080] [--host 127.0.0.1]
// Accepts the spec's test login (Test_CBMS / test@321 / PAN 999999999).

import { startMockServer } from '../dist/index.js';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};

const server = await startMockServer({ port: Number(flag('port', '8080')), host: flag('host', '127.0.0.1') });
console.log(`CBMS mock server on ${server.url} (POST /api/bill, /api/billreturn)`);

const stop = async () => {
  await server.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
