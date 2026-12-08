# @nepalkit/cbms-mock-server

> **Beta: not yet verified against the IRD sandbox.**

A fake IRD CBMS for tests and local development. By default it behaves like the real API: it stores
bills, answers 101 for a duplicate, 105 for a return without its bill, 100 for a wrong login and 104
for an invalid body. Tests can script any reply, a hang, or "save, then drop the connection" (a lost
reply). Unofficial.

```ts
import { SPEC_TEST_USER, startMockServer } from '@nepalkit/cbms-mock-server';

const mock = await startMockServer(); // random free port; accepts the spec's test login
mock.enqueue({ code: 103 }, { dropAfterSave: true }); // the next two requests
// ... point the SDK at mock.url ...
mock.bills.size; // what it stored
await mock.close();
```

Also a command: `cbms-mock-server --port 8080`. Nothing here talks to the IRD.

Node `>=20.19.0`. Private, not published yet. MIT.
