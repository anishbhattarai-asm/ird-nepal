# @nepalkit/cbms-client

> **Beta: not yet verified against the IRD sandbox.**

A thin client for the IRD CBMS API's two endpoints, `/api/bill` and `/api/billreturn`: one request
in, one typed result out, never a retry (the sync engine owns those). Unofficial.

```ts
import { createCbmsClient } from '@nepalkit/cbms-client';

const client = createCbmsClient({ env: 'sandbox', baseUrl: 'http://127.0.0.1:8080' }); // the mock server
const result = await client.sendBill(wireBill);
if (result.ok) console.log(result.irdCode, result.duplicate); // 200, or 101 for "already in CBMS"
else console.log(result.error.code); // AUTH, DATA, NEEDS_ORIGINAL or TRANSIENT
```

- `env: 'live'` uses `https://cbapi.ird.gov.np`; `env: 'sandbox'` requires `baseUrl` (the spec does not
  give one). https only, except localhost.
- Codes 100 to 105, HTTP errors, timeouts and lost replies map to typed results; code 101 on the bill
  endpoint means the bill is already in CBMS and counts as success.
- **IRD guard:** with `CBMS_IRD_GUARD=1` any IRD URL throws before a request is built, unless
  `CBMS_ALLOW_IRD=1`. The repo's tests and examples switch it on.

Node `>=20.19.0`. See [sync and offline](../../docs/sync-and-offline.md). Private, not published yet. MIT.
