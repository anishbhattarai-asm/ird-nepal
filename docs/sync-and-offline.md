# Sync and offline

## Store first, send second

Every bill is validated, numbered, frozen and stored before anything is sent. The worker then sends
due bills to CBMS. If the IRD is slow or the internet is down, the shop keeps billing.

| `sync.mode` | Who sends |
|:-|:-|
| `background` (default) | a timer in your process, every `intervalMs` (5 s) |
| `inline` | `issueInvoice()` tries once straight away; the background worker also runs for anything left |
| `external` | your cron or queue calls `cbms.syncOnce()` (or `cbms sync` from the CLI) |

## States

| State | Meaning | Leaves by |
|:-|:-|:-|
| PENDING | stored, not sent yet | a send |
| RETRYING | the IRD answered with a temporary error (103, 5xx) | the next try, after a backoff |
| WAITING_ORIGINAL | a credit note whose bill is not in CBMS yet | the bill syncing |
| PAUSED_AUTH | the IRD rejected the login (100); the shop is paused | new credentials, `resumeTenant()` or `credentialsChanged()` |
| SYNCED | in CBMS (200, or 101 "already there") | final |
| FAILED | `maxAttempts` temporary errors | `cbms retry` |
| REJECTED | the IRD refused the data (102, 104), or the stored bill was edited | a person, then `cbms retry` |

Retries back off 5 s, 15 s, 1 min, 5 min, 15 min, then every 30 min, with jitter. A reply lost
after the IRD saved the bill is safe: the retry gets 101 and the bill counts as synced.

## Offline

A send that gets no response (no network, timeout) is not counted as an attempt: the bill keeps its
place and the pass stops; the next pass is the connectivity check. Bills therefore never fail just
because the shop was offline. To notice a long outage:

- `backlog` fires with reason `'age'` once the oldest unsynced bill is older than `backlogAgeMs`
  (default 30 minutes), and with `'count'` above `backlogThreshold` bills (default 100); it repeats
  every `backlogAgeMs` while it lasts.
- `offline` and `online` events mark the change.
- `health()` is `degraded` while offline and `down` after `backlogAgeMs`.

When the connection is back, the backlog drains in issue order, at most `maxPerTenantPerTick` bills
per shop per pass.

## Order and concurrency

- Bills go in issue order per shop; a credit note never goes before its bill.
- Each send holds a lease, so several workers, processes or servers can share one database and never
  send a bill twice. A crashed worker's lease expires after `leaseMs`.
- Every update checks a version number, so a slow worker cannot overwrite a newer state.

## Many shops on one server

Pass `tenantId` on each bill and a credential resolver `(tenantId) => credentials`. Each shop has
its own pause on a rejected login and its own limit of requests in flight; the worker takes shops in
turn, so one shop's backlog cannot starve the others.

## Events and health

`issued`, `synced`, `retrying`, `failed`, `rejected`, `waitingOriginal`, `authFailed`,
`credentialsChanged`, `backlog`, `calendarExpiring`, `offline`, `online`, `workerError`.

`cbms.status(tenantId)` gives counts per state, the oldest unsynced bill and the last sync;
`cbms.health(tenantId)` gives `ok`, `degraded` or `down` for a `/health` endpoint.
