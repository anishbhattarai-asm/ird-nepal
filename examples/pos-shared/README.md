# pos-shared (example)

The POS used by both examples, written once:

- [src/service.mjs](src/service.mjs): `createPosService(...)` with `handle(method, path, body)`
  returning `{ status, body }`. The Express example serves it over HTTP, the Electron example over IPC.
- [public/](public): the page (`index.html` and `pos.js`, no inline script, strict CSP). It talks HTTP
  in a browser and IPC (`window.posBridge`) in Electron.
- [src/settings.mjs](src/settings.mjs): the environment variables and the guards against sending to a
  remote CBMS or an IRD host by accident.
- [src/network.mjs](src/network.mjs): the demo's "internet off" switch.
