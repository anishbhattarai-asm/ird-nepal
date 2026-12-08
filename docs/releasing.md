# Releasing

Nothing has been published. Every package is `private`, under the npm scope `@nepalkit` (the npm
org `nepalkit` exists, requires 2FA of its members and holds no packages yet; to change the scope,
`node scripts/set-scope.mjs @other-org`, then `npm install`). The first release is **0.1.0-beta.0**;
every package README says "Beta: not yet verified against the IRD sandbox."

## Day to day

```sh
npx changeset              # after a change users will notice: pick packages and patch/minor/major
npm run version-packages   # changesets into versions and CHANGELOG entries, then refreshes package-lock.json
```

Packages version independently; the examples are ignored. `.changeset/first-release.md` takes every
package to 0.1.0 (0.1.0-beta.0 while in pre mode).

## Beta (pre mode)

`.changeset/pre.json` puts Changesets in pre mode with the tag `beta`: versions come out as
`0.1.0-beta.0`, `0.1.0-beta.1` and so on, published under the npm tag `beta`
(`npm install @nepalkit/cbms@beta`). Changesets used in pre mode move to `.changeset/pre/`. For 0.1.0
itself, run `npx changeset pre exit` and version as usual. Hold 0.1.0 until the M0 sandbox probes have
confirmed the ⚠️ defaults.

## Checks

GitHub Actions ([.github/workflows/check.yml](../.github/workflows/check.yml)) runs `npm run check`
(typecheck, all tests, build, a smoke test of the built packages) on Node 22 and 24, the two LTS
lines, for every push to `main` and every pull request. The engines floor, Node 20.19, is declared
but not tested in CI.

## The release workflow

[.github/workflows/release.yml](../.github/workflows/release.yml) runs on every push to `main` and
does nothing until the repository variable `RELEASE_ENABLED` is `true`. Then, following the
Changesets guide for trusted publishing:

| Job | Does | Permissions |
|:-|:-|:-|
| select-mode | pending changesets: version; none, and versions not on npm yet: publish | read |
| version | opens or updates the "Version packages" pull request (versions, CHANGELOGs, lockfile) | contents and pull requests |
| pack | `npm run check`, then packs the tarballs to publish | read |
| publish | publishes the packed tarballs with npm trusted publishing, pushes git tags such as `@nepalkit/cbms-core@0.1.0-beta.0`; no GitHub Releases | contents, `id-token` |

- **Merging the Version packages pull request is the release decision.** The next run publishes.
- **No npm token anywhere.** Only the publish job can get one: a short-lived OIDC token from npm. It
  installs with `--ignore-scripts`, so no dependency's install script runs in it. Node 24 ships npm
  11.21; trusted publishing needs npm 11.5.1 and Node 22.14.
- **Not staged.** The Changesets docs say staged publishing does not work with Changesets yet, so
  `stagedPublishing` is off (nepal-pay stages through its own script instead).
- **No provenance.** npm does not generate provenance for packages published from a private
  repository. If this repository becomes public, provenance comes by itself, and an `npm` environment
  with required reviewers can add a second approval (GitHub Free, Pro and Team offer required
  reviewers on public repositories only).

## The first publish

Trusted publishing cannot do the first publish: a trusted publisher is set in a package's own
settings on npmjs.com, so the package has to exist first. With the repository private, a CI publish
would carry no provenance either, so publishing the first version by hand loses nothing.

1. Remove `"private": true` from the nine packages under `packages/` (not from the examples).
2. `npm run version-packages`, review the versions and CHANGELOGs, commit.
3. `npm run check`, then `npx changeset publish` on your machine. npm asks for 2FA (it may ask once
   per package). This publishes 0.1.0-beta.0 of all nine under the tag `beta` and creates local git
   tags: push them with `git push --tags`.
4. Shortly before the next release (a new trusted publisher expires if it is not used within 2 days),
   for each package on npmjs.com: Settings, Trusted Publisher, GitHub Actions:

   | Field | Value |
   |:-|:-|
   | Organization or user | `anishbhattarai-asm` |
   | Repository | `ird-nepal` |
   | Workflow filename | `release.yml` |
   | Environment | leave empty |
   | Allowed actions | `npm publish` |

   Each package.json's `repository.url` already matches the repository, as npm requires.
5. Then, per package: Settings, Publishing access, "Require two-factor authentication and disallow
   tokens". Trusted publishing keeps working.
6. On GitHub: Settings, Actions, General, "Allow GitHub Actions to create and approve pull requests"
   (for the Version packages pull request), and Settings, Secrets and variables, Actions, Variables,
   `RELEASE_ENABLED` = `true`.

Another way: claim the names first (staging a package that does not exist yet publishes a public
`0.0.0-stage` placeholder), set up the trusted publishers, and let the workflow publish
0.1.0-beta.0. The cost is a placeholder version on each package, to deprecate afterwards.
