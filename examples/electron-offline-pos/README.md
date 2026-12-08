# Electron offline POS (example)

A desktop POS that keeps working without internet. Bills are validated, numbered and stored in a
local SQLite file the moment they are issued; the CBMS SDK sends them in the background and keeps
them waiting, in order, while the shop is offline. By default a mock CBMS runs inside the app, so
nothing goes to the IRD.

It is the same POS as [express-pos](../express-pos): both use the service and page in
[pos-shared](../pos-shared). Here the page talks to the main process over one IPC channel instead
of HTTP, so no port is opened that other programs on the computer could use to issue bills.

## Run

```sh
npm run build                                  # from the repo root: the example uses the built packages
npm install-scripts approve electron && npm install   # once: npm 11 blocks Electron's binary download by default
npm start -w electron-offline-pos
```

`npm run smoke -w electron-offline-pos` starts the app hidden, issues a bill through the real window,
preload and IPC, syncs it to the mock, prints `SMOKE ...` and quits (exit code 0 when it worked).

Bills are kept in `pos.db` in Electron's user-data folder for the app. The settings are the same
environment variables as the Express example ([settings.mjs](../pos-shared/src/settings.mjs)):
`CBMS_URL` with `CBMS_ALLOW_REMOTE=1` and a real login for another CBMS, and `CBMS_ALLOW_IRD=1` on top
of that for an IRD host.

## Requirements

Electron 45 (its Node 24 has `node:sqlite` built in; it needs no flag in Electron 35.0.2 and later).
The tests run the app's non-window parts under plain Node, which needs `^22.13.0 || >=23.4.0` for
`node:sqlite`.

## Security choices

- The renderer is sandboxed with context isolation and no Node integration. The preload exposes one
  function, `posBridge.request(method, path, body)`.
- The main process checks every request: only `GET` or `POST`, only `/api/` paths, plain-object
  bodies under 100 kB ([ipc.mjs](src/ipc.mjs)).
- The page has a strict Content Security Policy (no inline scripts), cannot navigate away and cannot
  open windows.
- The SDK's IRD guard is on: an IRD URL throws before any request is built unless `CBMS_ALLOW_IRD=1`.

## Layout

| File | What |
|:-|:-|
| [src/main.mjs](src/main.mjs) | Electron lifecycle, window, IPC wiring, `--smoke` |
| [src/pos.mjs](src/pos.mjs) | Starts SQLite, the SDK, the mock and the service; no Electron APIs, so it is tested under Node |
| [src/ipc.mjs](src/ipc.mjs) | The request checks |
| [src/preload.cjs](src/preload.cjs) | The bridge the page sees |
