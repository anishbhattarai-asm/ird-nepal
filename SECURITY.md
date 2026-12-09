# Security

## Supported versions

| Version | Supported |
|:-|:-|
| 0.1.0-beta.x (latest beta) | Yes |

The packages are a beta, not yet verified against the IRD sandbox. Fixes go into the next beta.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: the **Security** tab of this repository, then
**Report a vulnerability**. Do not open a public issue for a security problem.

Never include real IRD logins, PANs of real taxpayers or real bills in a report; the mock server
(`@nepalkit/cbms-mock-server`) and the spec's test login are enough to show a problem.

Fixes are released as a new version, and affected versions are deprecated on npm.

## Scope

How the SDK handles IRD credentials, logs, stored bills and the IRD guard is described in
[docs/security.md](docs/security.md) and in [ARCHITECTURE.md](ARCHITECTURE.md#12-credentials-and-security).
