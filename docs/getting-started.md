# Getting started

Everything here runs against the mock CBMS on your machine. Nothing is sent to the IRD.

## 1. Install

```sh
npm install @nepalkit/cbms @nepalkit/cbms-adapters
npm install -D @nepalkit/cbms-mock-server
```

Node 20.19 or newer (22 or 24 for production; Node 20 is past end of life). The packages are
not on npm yet: until the first release, work inside this repo, where `npm install` at the root
links them.

## 2. Issue a bill

```ts
import { Cbms } from '@nepalkit/cbms';
import { memoryAdapter } from '@nepalkit/cbms-adapters/memory';
import { SPEC_TEST_USER, startMockServer } from '@nepalkit/cbms-mock-server';

const mock = await startMockServer();
const cbms = new Cbms({
  env: 'sandbox',
  baseUrl: mock.url,
  storage: memoryAdapter(), // use MongoDB, Postgres or SQLite for real bills
  credentials: SPEC_TEST_USER, // the public test login from the IRD spec
  sync: { mode: 'external' }, // we call syncOnce() ourselves here
});

const bill = await cbms.issueInvoice(
  {
    issuedAt: new Date(),
    buyer: { name: 'Ram Traders', pan: '987654321' },
    lines: [
      { name: 'Rice 25kg', qty: 2, unitPrice: 2500_00, tax: 'VAT' }, // amounts are paisa
      { name: 'Vegetables', qty: 1, unitPrice: 300_00, tax: 'EXEMPT' },
    ],
    discount: 100_00,
  },
  { series: 'INV' },
);
console.log(bill.number, bill.state, bill.payload.total_sales); // INV-83/84-000001 PENDING 5837.74
```

`issueInvoice` returns as soon as the bill is validated and stored. Bad input throws a
`ValidationError` with an `issues` list and stores nothing.

## 3. Sync it

```ts
await cbms.syncOnce();
console.log((await cbms.get(bill.id))?.state); // SYNCED
```

In an app, leave `sync.mode` at its default, `'background'`: a worker sends due bills every 5 seconds.

## 4. Watch it

```ts
cbms.on('synced', (r) => console.log('in CBMS', r.number));
cbms.on('authFailed', (tenantId) => alertOwner('The IRD rejected the login'));
cbms.on('backlog', (tenantId, status, reasons) => alertOwner(`Bills waiting: ${reasons}`));
console.log(await cbms.status(), await cbms.health());
```

## 5. Try the examples and the CLI

```sh
npm run demo                                  # the web POS, http://localhost:3000
npx cbms status --config cbms.config.mjs      # your app's storage, see the CLI README
```

## Before going live

Read [compliance](compliance.md) and [security](security.md), run the M0 sandbox probes
(`spike/m0-sandbox.mjs`, dry run by default), and check the ⚠️ defaults in the README's
"Open questions" table against what the sandbox says.
