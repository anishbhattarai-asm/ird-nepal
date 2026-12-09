---
"@nepalkit/cbms-adapters": minor
---

The MongoDB adapter now needs the `mongodb` driver 7.9.1 or newer (peer range `>=7.9.1`, was
`>=6.0.0`). Earlier drivers have known security bugs: GHSA-qmhq-mh7j-xr7c (critical, SRV lookups
can send traffic to another domain), GHSA-77w5-j825-v4qm (high, a timeout can expose other users'
replies), and the credential issues fixed in 7.9.1. Upgrade the driver before updating; npm refuses
the install while an older driver is in place.
