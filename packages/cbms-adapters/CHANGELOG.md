# @nepalkit/cbms-adapters

## 0.1.0-beta.1

### Minor Changes

- 200188d: The MongoDB adapter now needs the `mongodb` driver 7.9.1 or newer (peer range `>=7.9.1`, was
  `>=6.0.0`). Earlier drivers have known security bugs: GHSA-qmhq-mh7j-xr7c (critical, SRV lookups
  can send traffic to another domain), GHSA-77w5-j825-v4qm (high, a timeout can expose other users'
  replies), and the credential issues fixed in 7.9.1. Upgrade the driver before updating; npm refuses
  the install while an older driver is in place.

### Patch Changes

- 967e687: Package pages on npm link to the package's own folder on GitHub (homepage) and to the issue tracker (bugs).
- Updated dependencies [967e687]
  - @nepalkit/cbms-core@0.1.0-beta.1

## 0.1.0-beta.0

### Minor Changes

- ec5fd2d: First release: issue bills and credit notes, store them first and sync them to the IRD CBMS in the
  background; memory, MongoDB, Postgres and SQLite storage; Sales, Purchase, Credit Note and Debit
  Note Books and the sync report; the `cbms` command and a mock CBMS for tests.

### Patch Changes

- Updated dependencies [ec5fd2d]
  - @nepalkit/cbms-core@0.1.0-beta.0
