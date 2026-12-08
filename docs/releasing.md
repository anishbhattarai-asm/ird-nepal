# Releasing

Nothing has been published. Every package is `private`, under the npm scope `@nepalkit` (the npm
org `nepalkit` exists and holds no packages yet).

## Day to day

```sh
npx changeset              # after a change users will notice: pick packages and patch/minor/major
npm run version-packages   # turns pending changesets into versions and CHANGELOG entries
```

Packages version independently; the examples are ignored. `.changeset/first-release.md` already takes
every package to 0.1.0.

## Checks

GitHub Actions ([.github/workflows/check.yml](../.github/workflows/check.yml)) runs `npm run check`
(typecheck, all tests, build, a smoke test of the built packages) on Node 22 and 24, the two LTS
lines, for every push to `main` and every pull request. The engines floor, Node 20.19, is declared
but not tested in CI.

## Before the first publish

1. Scope: done, `@nepalkit`. To change it again, `node scripts/set-scope.mjs @other-org` and
   `npm install`.
2. Remove `"private": true` from the nine packages under `packages/` (not from the examples).
3. Add `repository`, `homepage` and `bugs` to each package.json (github.com/anishbhattarai-asm/ird-nepal,
   private for now).
4. Decide the publish flow. `.changeset/config.json` has `"stagedPublishing": true` and
   `"access": "public"`, matching npm staged publishing with approval on npmjs.com, as used for
   nepal-pay; set up npm trusted publishing for a release workflow if you want provenance.
5. `npm run check`, then `npm run version-packages`, review the versions and CHANGELOGs, commit.
6. `npx changeset publish` (or the release workflow), then tag.

Hold the first release until the M0 sandbox probes have confirmed the ⚠️ defaults.
