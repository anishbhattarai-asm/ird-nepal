# @nepalkit/cbms-cli

> **Beta: not yet verified against the IRD sandbox.**

The `cbms` command, for the people who run a CBMS integration. Unofficial.

```sh
cbms status                 # counts per state, health, oldest unsynced bill, calendar days left
cbms list                   # FAILED and REJECTED bills with their last error (--state to choose)
cbms show <id>              # one bill: state, last IRD code, payload, audit trail
cbms sync                   # one sending pass, for cron; exit 1 when CBMS did not answer
cbms retry <id>             # send a FAILED or REJECTED bill again (--all for every FAILED one)
cbms resume                 # after fixing the IRD password: un-pause the tenant
cbms test-login --url <u>   # check a login with a probe CBMS cannot store
cbms calendar               # when the BS calendar runs out
```

It works on your app's own storage through a config module, `--config cbms.config.mjs` (or
`$CBMS_CONFIG`), whose default export is the `Cbms` config and whose optional `close` export closes
your database client. `--tenant`, `--json`, `--actor` and `--verbose` work everywhere. The password
comes only from the config or `$CBMS_PASS`, never from a flag.

`test-login` sends a zero-amount credit note for an invoice that cannot exist and reads the answer:
code 100 means a wrong login, 105 (or 101) means the login worked and nothing was stored. That order of
checks on the IRD side is unconfirmed until the sandbox spike (M0), so any non-local URL needs
`--confirm-remote`.

Node `>=20.19.0`. Private, not published yet. MIT.
