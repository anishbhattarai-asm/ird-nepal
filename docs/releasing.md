# Releasing

**0.1.0-beta.0** is on npm since 2026-12-09, published by hand (see
[the first publish](#the-first-publish-010-beta0-by-hand)). The nine packages are under the npm
scope `@nepalkit` (the npm org `nepalkit` requires 2FA of its members; to change the scope,
`node scripts/set-scope.mjs @other-org`, then `npm install`). Every package README says "Beta: not
yet verified against the IRD sandbox." The repository is public.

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

In pre mode a release moves only the `beta` tag; `latest` stays where it was. So after each beta, move
`latest` by hand (2FA) so a plain install gets it:

```sh
npm dist-tag add @nepalkit/<name>@0.1.0-beta.<n> latest   # for each of the nine
```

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
| publish | waits for approval in the `npm-publish` environment, then publishes the packed tarballs with npm trusted publishing and provenance, and pushes git tags such as `@nepalkit/cbms-core@0.1.0-beta.0`; no GitHub Releases | contents, `id-token` |

- **Two decisions per release.** Merging the Version packages pull request starts it; the publish
  job then waits until the required reviewer approves it on the run's page (Review deployments).
- **No npm token anywhere.** Only the publish job can get one: a short-lived OIDC token from npm. It
  installs with `--ignore-scripts`, so no dependency's install script runs in it. Node 24 ships npm
  11.21; trusted publishing needs npm 11.5.1 and Node 22.14.
- **Provenance on.** The publish job sets `NPM_CONFIG_PROVENANCE=true`, so every version links to
  the commit and workflow run that built it, and npm fails rather than publishing without it.
  Users can check with `npm audit signatures`.
- **Needs the repository public.** npm generates provenance only for public repositories, and GitHub
  Free configures environments and required reviewers only on public repositories.
- **Not staged.** The Changesets docs say staged publishing does not work with Changesets yet, so
  `stagedPublishing` is off (nepal-pay stages through its own script instead).

## The first publish: 0.1.0-beta.0 by hand

Trusted publishing cannot do the first publish. npm keeps trusted publishers in a package's own
settings and refuses one for a package that does not exist yet (`npm trust github` answers 404).
Claiming the names by staging does not help either: rejecting a new package's only staged version
deletes its `0.0.0-stage` placeholder and the package with it (tried on 2026-12-09). Publishing
such a name then failed with `E409 Conflict` ("not fully processed"), and running it again a few
minutes later worked. So 0.1.0-beta.0 is published from a terminal and is the one version without
provenance.

1. `npm run version-packages`, review the versions and CHANGELOGs, commit, push.
2. In a terminal in the repository: `npm run check`, then `npx changeset publish`. npm asks for 2FA
   in the browser (it may ask once per package). It publishes the nine under the tag `beta` and
   creates git tags: push them with `git push --tags`.
3. `npm view @nepalkit/<name> dist-tags`: if `latest` does not point at `0.1.0-beta.0`, run
   `npm dist-tag add @nepalkit/<name>@0.1.0-beta.0 latest`, so a plain install gets the beta.

## Settings for the workflow

All done on 2026-12-09, before the 0.1.0-beta.1 release; kept here for reference.

1. **GitHub environment** `npm-publish` (created 2026-12-09): required reviewer
   `anishbhattarai-asm`; deployment branches and tags: selected, `main`; "Prevent self-review" off,
   since the same person merges and approves. It must exist before the workflow runs: a workflow
   that names a missing environment creates it without protection.
2. **npm trusted publisher**, per package, with 2FA. A new one expires if no publish uses it within
   2 days, so set them up just before the next release. On npmjs.com (Settings, Trusted Publisher,
   GitHub Actions) or from a terminal:

   ```sh
   npm trust github @nepalkit/<name> --file release.yml --repo anishbhattarai-asm/ird-nepal --env npm-publish --allow-publish -y
   ```

   | Field | Value |
   |:-|:-|
   | Organization or user | `anishbhattarai-asm` |
   | Repository | `ird-nepal` |
   | Workflow filename | `release.yml` |
   | Environment | `npm-publish` |
   | Allowed actions | `npm publish` |

   Each package.json's `repository.url` already matches the repository, as npm requires.
3. **GitHub Actions.** Settings, Actions, General, "Allow GitHub Actions to create and approve pull
   requests" (for the Version packages pull request); then Settings, Secrets and variables, Actions,
   Variables, `RELEASE_ENABLED` = `true`.
4. **npm publishing access**, per package, once a publish from the workflow has worked: "Require
   two-factor authentication and disallow tokens". Trusted publishing keeps working; npm's advice is
   to verify trusted publishing first and restrict tokens after.
