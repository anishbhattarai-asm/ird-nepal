// Electron main process for the offline desktop POS.
//
//   npm run build                                (once, from the repo root)
//   npm start -w electron-offline-pos
//   npm run smoke -w electron-offline-pos        (starts hidden, issues and syncs a bill, prints OK, quits)
//
// Bills are kept in pos.db in the app's user-data folder. Settings are the same environment
// variables as the Express example (pos-shared/src/settings.mjs); by default a mock CBMS runs in
// this process, so nothing goes to the IRD.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, app, ipcMain } from 'electron';
import { publicDir } from 'pos-shared/service';
import { CHANNEL, createRequestHandler } from './ipc.mjs';
import { startPos } from './pos.mjs';

const smoke = process.argv.includes('--smoke');
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));
let pos;

function createWindow({ show }) {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    show,
    title: 'Example POS',
    webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // The page is local; it never navigates or opens windows.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  return win;
}

/** End to end through the real renderer, preload and IPC: issue, sync, print. */
async function runSmoke(win) {
  const call = (method, path, body) => win.webContents.executeJavaScript(`window.posBridge.request(${JSON.stringify(method)}, ${JSON.stringify(path)}, ${JSON.stringify(body)})`);
  const issued = await call('POST', '/api/invoices', {
    buyer: { name: 'राम ट्रेडर्स', pan: '987654321' },
    lines: [{ name: 'Rice 25kg', qty: 2, unitPrice: 250000, tax: 'VAT' }],
  });
  if (issued.status !== 201) throw new Error(`issue failed: ${JSON.stringify(issued.body)}`);
  await pos.cbms.syncOnce();
  const printed = await call('POST', `/api/bills/${issued.body.id}/print`, {});
  const refused = await call('DELETE', '/api/bills', null);
  console.log(`SMOKE ${issued.body.number} ${printed.body.state} ${printed.body.dates.bs} total ${printed.body.total}, bad request -> ${refused.status}`);
  return printed.body.state === 'SYNCED' && refused.status === 400;
}

app.whenReady().then(async () => {
  try {
    pos = await startPos({ dataDir: smoke ? mkdtempSync(join(tmpdir(), 'cbms-electron-')) : app.getPath('userData') });
    ipcMain.handle(CHANNEL, createRequestHandler(pos.service));
    const win = createWindow({ show: !smoke });
    await win.loadFile(join(publicDir, 'index.html'));
    console.log(`POS ready. Bills in ${pos.info.dbFile}. CBMS: ${pos.info.cbms}`);
    if (smoke) {
      const ok = await runSmoke(win);
      await pos.close();
      app.exit(ok ? 0 : 1);
    }
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});

app.on('window-all-closed', async () => {
  await pos?.close();
  app.quit();
});
