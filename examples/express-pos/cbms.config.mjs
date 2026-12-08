// Config for the `cbms` CLI, pointing at the same MongoDB as the example POS.
//
//   MONGO_URL=mongodb://localhost:27017 npm start -w express-pos
//   MONGO_URL=mongodb://localhost:27017 npx cbms status --config examples/express-pos/cbms.config.mjs
//
// It uses the same environment variables as the POS (see pos-shared/src/settings.mjs). Without CBMS_URL it
// talks to the POS's built-in mock CBMS on MOCK_PORT, so `cbms sync` only works while the POS runs.

import { MongoClient } from 'mongodb';
import { mongoAdapter } from '@cbms-local/cbms-adapters/mongodb';
import { settingsFromEnv } from 'pos-shared/settings';

// The SDK's IRD guard: a URL on an IRD host throws before any request is built, unless CBMS_ALLOW_IRD=1.
process.env.CBMS_IRD_GUARD = '1';

const settings = settingsFromEnv(process.env);
if (!settings.mongoUrl) throw new Error('Set MONGO_URL: the CLI must read the same database as the POS');

const client = await MongoClient.connect(settings.mongoUrl);

export default {
  env: 'sandbox',
  baseUrl: settings.cbmsUrl ?? `http://127.0.0.1:${settings.mockPort}`,
  storage: mongoAdapter({ db: client.db(settings.mongoDb) }),
  credentials: settings.credentials,
};

export const close = () => client.close();
