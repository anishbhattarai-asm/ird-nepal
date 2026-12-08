// Starts the offline POS without any Electron APIs, so it can be tested under plain Node:
// a SQLite file for the bills, the CBMS SDK syncing in the background, and the shared POS service.

import { join } from 'node:path';
import { Cbms, createCbmsClient } from '@cbms-local/cbms';
import { openSqlite, sqliteAdapter } from '@cbms-local/cbms-adapter-sqlite';
import { startMockServer } from '@cbms-local/cbms-mock-server';
import { switchableClient } from 'pos-shared/network';
import { createPosService } from 'pos-shared/service';
import { settingsFromEnv } from 'pos-shared/settings';

// The SDK's IRD guard: a URL on an IRD host throws before any request is built, unless CBMS_ALLOW_IRD=1.
process.env.CBMS_IRD_GUARD = '1';

/**
 * @param {object} options
 * @param {string} options.dataDir  where pos.db lives (Electron: app.getPath('userData'))
 * @param {Record<string, string | undefined>} [options.env]  settings, as in pos-shared/settings
 * @param {import('@cbms-local/cbms').Logger} [options.logger]
 */
export async function startPos({ dataDir, env = process.env, logger }) {
  const settings = settingsFromEnv(env);

  // CBMS: a mock in this process unless CBMS_URL is set. Any free port, unless MOCK_PORT says.
  const mock = settings.cbmsUrl ? undefined : await startMockServer({ port: env.MOCK_PORT ? settings.mockPort : 0 });
  const baseUrl = settings.cbmsUrl ?? mock.url;
  const network = mock ? { online: true } : undefined;
  const real = createCbmsClient({ env: 'sandbox', baseUrl });
  const client = network ? switchableClient(real, network) : real;

  // Bills live in one SQLite file: they survive restarts and power cuts, and wait there while offline.
  const dbFile = join(dataDir, 'pos.db');
  const database = await openSqlite(dbFile);
  const storage = sqliteAdapter({ database });

  const cbms = new Cbms({
    env: 'sandbox',
    baseUrl,
    client,
    storage,
    credentials: settings.credentials,
    ...(logger ? { logger } : {}),
    sync: { mode: 'background', intervalMs: 2000, backlogAgeMs: settings.backlogAgeMs },
  });

  const service = createPosService({ cbms, storage, sellerPan: settings.credentials.sellerPan, shopName: 'Example Shop (offline desktop)', network });

  return {
    service,
    cbms,
    info: { dbFile, cbms: mock ? `mock at ${mock.url} (nothing goes to the IRD)` : baseUrl },
    async close() {
      await cbms.close();
      await mock?.close();
      database.close();
    },
  };
}
