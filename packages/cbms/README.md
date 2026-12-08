# @nepalkit/cbms

> **Beta: not yet verified against the IRD sandbox.**

The CBMS SDK in one import: everything from `cbms-core`, `cbms-client` and `cbms-sync`. Issue sales
bills and credit notes for Nepal's IRD Central Billing Monitoring System (CBMS); they are validated,
frozen and stored first, then sent to the IRD in the background, safely across outages and retries.
Unofficial.

```sh
npm install @nepalkit/cbms @nepalkit/cbms-adapters
```

```ts
import { Cbms } from '@nepalkit/cbms';
import { mongoAdapter } from '@nepalkit/cbms-adapters/mongodb';

const cbms = new Cbms({
  env: 'live',
  storage: mongoAdapter({ db }),
  credentials: async (tenantId) => vault.get(tenantId), // { username, password, sellerPan }
});

const bill = await cbms.issueInvoice(
  {
    issuedAt: new Date(),
    buyer: { name: 'Ram Traders', pan: '987654321' },
    lines: [{ name: 'Rice 25kg', qty: 2, unitPrice: 2500_00, tax: 'VAT' }], // paisa
  },
  { series: 'INV' }, // numbered INV-83/84-000001, one sequence per fiscal year
);
cbms.on('synced', (r) => console.log('in CBMS', r.number));
```

Node `>=20.19.0`. Start with the [getting started guide](../../docs/getting-started.md); the
[configuration reference](../../ARCHITECTURE.md#19-configuration-reference) lists every option.

Private, not published yet. MIT.
