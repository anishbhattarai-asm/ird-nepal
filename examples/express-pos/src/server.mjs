// Starts the example POS. By default it also starts a mock CBMS in this process, so nothing is
// sent to the IRD. See settings.mjs for the environment variables.
//
//   npm run build        (once, from the repo root: the example uses the built packages)
//   npm start -w express-pos
//   open http://localhost:3000

import { Cbms, createCbmsClient } from '@cbms-local/cbms';
import { memoryAdapter } from '@cbms-local/cbms-adapters/memory';
import { startMockServer } from '@cbms-local/cbms-mock-server';
import { createApp } from './app.mjs';
import { switchableClient } from 'pos-shared/network';
import { settingsFromEnv } from 'pos-shared/settings';

// The SDK's IRD guard: a URL on an IRD host throws before any request is built, unless CBMS_ALLOW_IRD=1.
process.env.CBMS_IRD_GUARD = '1';

let settings;
try {
  settings = settingsFromEnv(process.env);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

// CBMS: the built-in mock unless CBMS_URL is set.
let mock;
let baseUrl = settings.cbmsUrl;
const network = settings.cbmsUrl ? undefined : { online: true };
if (!baseUrl) {
  mock = await startMockServer({ port: settings.mockPort });
  baseUrl = mock.url;
}

// The "internet down" switch on the page only exists with the mock.
const real = createCbmsClient({ env: 'sandbox', baseUrl });
const client = network ? switchableClient(real, network) : real;

// Storage: MongoDB when MONGO_URL is set, else memory (lost on restart).
let storage;
let mongo;
if (settings.mongoUrl) {
  const { MongoClient } = await import('mongodb');
  const { mongoAdapter } = await import('@cbms-local/cbms-adapters/mongodb');
  mongo = await MongoClient.connect(settings.mongoUrl);
  storage = mongoAdapter({ db: mongo.db(settings.mongoDb) });
  await storage.ensureIndexes();
} else {
  storage = memoryAdapter();
}

const logger = {
  debug() {},
  info: (obj, msg) => console.log(`[cbms] ${msg}`, obj.number ?? ''),
  warn: (obj, msg) => console.warn(`[cbms] ${msg}`, JSON.stringify(obj)),
  error: (obj, msg) => console.error(`[cbms] ${msg}`, JSON.stringify(obj)),
};

const cbms = new Cbms({
  env: 'sandbox',
  baseUrl,
  client,
  storage,
  credentials: settings.credentials,
  logger,
  sync: { mode: 'background', intervalMs: 2000, backlogAgeMs: settings.backlogAgeMs },
});
cbms.on('authFailed', (tenantId) => console.error(`[pos] IRD rejected the login for ${tenantId}; fix it, then run: cbms resume`));
cbms.on('backlog', (tenantId, status, reasons) =>
  console.warn(`[pos] backlog for ${tenantId} (${reasons.join(', ')}): ${status.unsynced} unsynced, oldest ${status.oldestUnsyncedAt?.toISOString()}`),
);
cbms.on('calendarExpiring', (s) => console.warn(`[pos] BS calendar ends ${s.lastSupportedBs}: ${s.daysLeft} day(s) left`));

const app = createApp({ cbms, storage, sellerPan: settings.credentials.sellerPan, network });
const server = app.listen(settings.port, () => {
  console.log(`POS:  http://localhost:${settings.port}`);
  console.log(mock ? `CBMS: mock at ${mock.url} (nothing goes to the IRD)` : `CBMS: ${baseUrl}`);
  console.log(`Bills are kept in ${settings.mongoUrl ? `MongoDB (${settings.mongoDb})` : 'memory, lost on restart'}.`);
});

async function shutdown() {
  server.close();
  await cbms.close();
  await mock?.close();
  await mongo?.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
