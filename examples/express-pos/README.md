# Express POS (example)

The example POS over HTTP: the shared service from [pos-shared](../pos-shared) behind `/api`, the
shared page as static files, and `/health` (503 when CBMS is down for this shop).

```sh
npm run demo      # from the repo root: builds the packages and starts this on http://localhost:3000
```

By default a mock CBMS runs in the same process, so nothing goes to the IRD, and bills are kept in
memory. Settings ([settings.mjs](../pos-shared/src/settings.mjs)): `PORT`, `MOCK_PORT`, `MONGO_URL` and
`MONGO_DB` for MongoDB, `CBMS_URL` with `CBMS_ALLOW_REMOTE=1` and `CBMS_USER`, `CBMS_PASS`, `CBMS_PAN`
for another CBMS, and `CBMS_ALLOW_IRD=1` on top for an IRD host.

With `MONGO_URL` set, the `cbms` command can work on the same bills:
`npx cbms status --config examples/express-pos/cbms.config.mjs`.
