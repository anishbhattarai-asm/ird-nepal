// Uses the built packages the way an app would: import from @cbms-local/cbms, ESM and CJS.
import { createRequire } from 'node:module';
import { Cbms, ValidationError } from '@cbms-local/cbms';
import { memoryAdapter } from '@cbms-local/cbms-adapters/memory';
import { startMockServer } from '@cbms-local/cbms-mock-server';

const server = await startMockServer();
const cbms = new Cbms({
  env: 'sandbox',
  baseUrl: server.url,
  storage: memoryAdapter(),
  credentials: { username: 'Test_CBMS', password: 'test@321', sellerPan: '999999999' },
  sync: { mode: 'external' },
});
const bill = await cbms.issueInvoice({
  invoiceNumber: 'INV-83/84-000123',
  issuedAt: new Date(),
  buyer: { name: 'Ram Traders', pan: '987654321' },
  lines: [
    { name: 'Rice 25kg', qty: 2, unitPrice: 2500_00, tax: 'VAT' },
    { name: 'Vegetables', qty: 1, unitPrice: 300_00, tax: 'EXEMPT' },
  ],
  discount: 100_00,
});
await cbms.syncOnce();
const after = await cbms.get(bill.id);
console.log('ESM', after.state, after.payload.invoice_date, after.payload.fiscal_year, after.payload.total_sales);
try {
  await cbms.issueInvoice({ invoiceNumber: 'X' });
} catch (e) {
  console.log('ESM validation', e instanceof ValidationError, e.code);
}
await cbms.close();
await server.close();

const require = createRequire(import.meta.url);
const cjs = require('@cbms-local/cbms');
console.log('CJS', typeof cjs.Cbms, cjs.formatBsDate(cjs.bsDateOf(new Date('2026-12-08T10:00:00+05:45'))));
