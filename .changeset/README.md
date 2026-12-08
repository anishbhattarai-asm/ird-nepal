# Changesets

Each change that should reach users gets a changeset: `npx changeset` asks which packages changed and
how (patch, minor, major) and writes a small file here. `npm run version-packages` turns them into
version bumps and CHANGELOG entries. Packages version independently; the examples are ignored.

Nothing is published from this repo yet: every package is `private`, under the npm scope
`@nepalkit`. Pre mode is on (`pre.json`, tag `beta`), so versions come out as `0.1.0-beta.0`. See
[docs/releasing.md](../docs/releasing.md) before the first release.
