# Releasing

Nothing has been published. Every package is `private`, under the npm scope `@nepalkit` (the npm
org `nepalkit` exists, requires 2FA of its members and holds no packages yet; to change the scope,
`node scripts/set-scope.mjs @other-org`, then `npm install`). The first release is **0.1.0-beta.0**;
every package README says "Beta: not yet verified against the IRD sandbox." The repository goes
public before the first publish.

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

## Settings

Before `RELEASE_ENABLED` is set, all on the public repository:

1. **GitHub environment.** Settings, Environments, New environment `npm-publish`: required reviewer
   `anishbhattarai-asm`; deployment branches and tags: selected, `main`. Leave "Prevent self-review"
   off, since the same person merges and approves. Create it first: a workflow that names a missing
   environment creates it without protection.
2. **npm trusted publisher**, per package on npmjs.com, Settings, Trusted Publisher, GitHub Actions.
   A new one expires if no publish uses it within 2 days, so set these up just before the first
   publish from the workflow.

   | Field | Value |
   |:-|:-|
   | Organization or user | `anishbhattarai-asm` |
   | Repository | `ird-nepal` |
   | Workflow filename | `release.yml` |
   | Environment | `npm-publish` |
   | Allowed actions | `npm publish` |

   Each package.json's `repository.url` already matches the repository, as npm requires.
3. **npm publishing access**, per package: "Require two-factor authentication and disallow tokens".
   Trusted publishing keeps working.
4. **GitHub Actions.** Settings, Actions, General, "Allow GitHub Actions to create and approve pull
   requests" (for the Version packages pull request); then Settings, Secrets and variables, Actions,
   Variables, `RELEASE_ENABLED` = `true`.

## The first publish

Trusted publishing cannot do the first publish: a trusted publisher is set in a package's own
settings on npmjs.com, so each package has to exist first. Both ways start by removing
`"private": true` from the nine packages under `packages/` (not from the examples).

**A. Claim the names, then publish from the workflow.** Every version, 0.1.0-beta.0 included, has
provenance.

1. `npm run build`, then in each package directory `npm stage publish --access public`, still at
   0.0.0. Staging a package that does not exist yet publishes a public `0.0.0-stage` placeholder,
   which creates the package; staging needs no 2FA.
2. Reject the staged 0.0.0 versions on npmjs.com, Staged Packages, so they never go live. Check
   that each package page exists.
3. Do the settings above, push: the workflow opens the Version packages pull request. Merge it,
   approve the publish job, and 0.1.0-beta.0 goes out under the tag `beta`.
4. Check `npm view @nepalkit/<name> dist-tags`. If `latest` still points at `0.0.0-stage`, a plain
   install would get the empty placeholder: move it with
   `npm dist-tag add @nepalkit/<name>@0.1.0-beta.0 latest`. Then deprecate the placeholders:
   `npm deprecate "@nepalkit/<name>@0.0.0-stage" "placeholder"`.

**B. Publish 0.1.0-beta.0 by hand.** Simpler, but that one version has no provenance (it needs a
CI build); every later one does.

1. `npm run version-packages`, review the versions and CHANGELOGs, commit.
2. `npm run check`, then `npx changeset publish` on your machine. npm asks for 2FA (it may ask once
   per package). Push the git tags it creates: `git push --tags`.
3. Do the settings above before the next release.
