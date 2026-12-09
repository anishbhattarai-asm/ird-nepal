# Security

## IRD credentials

- CBMS uses each shop's own IRD login. Give the SDK a resolver, `credentials: (tenantId) => vault.get(tenantId)`,
  and keep logins encrypted at rest (for example AES-256-GCM, key from an env var or a KMS), never in
  the repo.
- Passwords are never stored by the SDK: the frozen payload has no credentials; they are added at
  send time.
- A rejected login (code 100) pauses only that shop, after at most the requests already in flight, so
  retries cannot lock the account. When the login changes, the SDK notices (or your app calls
  `cbms.credentialsChanged(tenantId, actor)`), audits it by field name only and resumes the shop.

## Logs and errors

- `password` and `username` keys are masked in every log line, at any depth, and any password the SDK
  has seen is masked inside text such as error messages.
- Errors from your credential resolver are re-wrapped with known secrets masked before they reach
  logs or events. A password your resolver puts in an error before the SDK has ever seen it cannot be
  recognised, so keep secrets out of resolver errors.
- A test runs a whole flow (success, retries, lost replies, a rejected login, a failing resolver) and
  checks that no password or username appears in any log line, event, error, stored bill or audit entry.

## The IRD guard

With `CBMS_IRD_GUARD=1`, any URL on an IRD host throws a ConfigError before a request is built, unless
`CBMS_ALLOW_IRD=1` is also set. Every test worker switches it on and also blocks IRD hosts in `fetch`
and DNS lookups; the examples switch it on too, and a test fails if any test, example or script
contains a real IRD host name. Production apps do not set `CBMS_IRD_GUARD`.

## Stored bills

- The payload hash is checked before every send; an edited bill is never sent, it is REJECTED and
  audited as `tamper`.
- No delete in the API; the SQL adapters' triggers refuse `DELETE` on bills and any change to audit
  entries.
- Requests to CBMS carry the password, so the client requires https (plain http only for localhost).

## The examples

The Electron POS sandboxes its page, exposes one IPC function, checks every request in the main
process, and uses a strict Content Security Policy; there is no local port for other programs to use.
Both examples refuse a remote CBMS without `CBMS_ALLOW_REMOTE=1` and an IRD host without
`CBMS_ALLOW_IRD=1`.

## Data residency

IRD rules require cloud billing servers to be in Nepal ⚠️. The SDK cannot enforce this.

## Reporting a problem

Report vulnerabilities privately, as [SECURITY.md](../SECURITY.md) describes: the repository's Security tab,
then Report a vulnerability. Not in a public issue.
