# Opt-in Renovate presets

Choose one [GitHub preset](https://docs.renovatebot.com/config-presets/#github) in the consuming repository's `renovate.json`.
Replace `<commit>` with the reviewed 40-character commit SHA from this repository. Review the diff before changing the pin.

```json
{
  "extends": ["github>zaks-io/.github//presets/renovate/v1/routine#<commit>"]
}
```

- **routine** allows branch creation and updates on Tuesdays from 1 to 5 a.m. Pacific. The [schedule](https://docs.renovatebot.com/configuration-options/#schedule) requires a Renovate run in that window. It allows two concurrent routine PRs and two per hour. Only minor and patch updates to `eslint` and `@eslint/js` are grouped together. Major PRs require [Dependency Dashboard approval](https://docs.renovatebot.com/configuration-options/#dependencydashboardapproval). Keep issues available for the dashboard.
- Routine releases wait [three days](https://docs.renovatebot.com/configuration-options/#minimumreleaseage) plus Renovate's default buffer where timestamps exist. Releases without timestamps can proceed. Renovate proposes [GitHub Actions SHA pins](https://docs.renovatebot.com/presets-helpers/#helperspingithubactiondigests) and [supported container digest pins](https://docs.renovatebot.com/presets-docker/#dockerpindigests) on separate branches per dependency and tag.
- **locks** replaces `routine` in the path. It [inherits the same revision](https://docs.renovatebot.com/config-presets/#relative-preset-references) and adds weekly [lockfile refreshes](https://docs.renovatebot.com/configuration-options/#lockfilemaintenance) on separate branches per supported manager. Refreshes run the package manager and can change many transitive dependencies. Check each ecosystem's age controls separately. All presets keep [install scripts disabled](https://docs.renovatebot.com/configuration-options/#ignorescripts) where supported.
- **automerge** replaces `routine` in the path. It opens one weekly PR of safe updates and merges it after checks pass. It stands alone and does not extend `routine`. Read the next section before adopting it.

## Automerge

### Before you adopt it

1. **Require a CI check on the default branch.** Use a [ruleset](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-status-checks-to-pass-before-merging) that names a check covering type checks, tests and a build. Renovate waits when there are no checks, or when one is pending or failed, but it [counts skipped and neutral checks as passed](https://github.com/renovatebot/renovate/blob/45.49.0/lib/modules/platform/github/index.ts). It cannot tell a test run from a review bot. GitHub also [accepts a required job that was skipped](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks), so the job must always run its tests or fail.
2. **Set a release age in the package manager.** Renovate's three-day wait covers only the versions Renovate selects. The package manager picks the rest, including new transitive packages, and can pick one published minutes ago.

| Manager | Commit this setting | Needs | Merges itself when |
| --- | --- | --- | --- |
| [pnpm](https://pnpm.io/settings/dependency-resolution#minimumreleaseage) | `minimumReleaseAge: 4320` and `minimumReleaseAgeStrict: true` in `pnpm-workspace.yaml` | `>=10.17 <11`, `>=11.0.4 <12` or `>=12.3` | Exact, or in range and locked |
| [npm](https://docs.npmjs.com/cli/v11/using-npm/config#min-release-age) | `min-release-age=3` in `.npmrc` | 11.10 | Exact, or in range and locked |
| [Yarn](https://yarnpkg.com/configuration/yarnrc) | `npmMinimalAgeGate: 4320` in `.yarnrc.yml` | 4.10 | Exact only |
| [Bun](https://bun.com/docs/pm/cli/install#minimum-release-age) | `minimumReleaseAge = 259200` under `[install]` in `bunfig.toml` | 1.3 | Exact only |
| [uv](https://docs.astral.sh/uv/reference/settings/#exclude-newer) | `exclude-newer = "3 days"` and `required-version = ">=0.9.17"` under `[tool.uv]` | 0.9.17 | Exact, or in range and locked |
| [Cargo](https://doc.rust-lang.org/cargo/reference/config.html) | `global-min-publish-age = "3 days"` under `[registry]` in `.cargo/config.toml` | Rust 1.100 | In range and locked |
| PDM | None checked here. [Turn automerge off](#check-before-adopting) | | |
| Poetry, pip requirements | | | Never |

Pin the package manager version in the repository, because older versions ignore these settings. Write Yarn's value in minutes, because some 4.10 releases read `"3d"` as three minutes. Current pnpm also [rechecks versions already in the lockfile](https://pnpm.io/settings/dependency-resolution#trustlockfile). Bun does not, so do not rely on this elsewhere.

Without the npm setting, Renovate passes `--before` but [retries without it](https://github.com/renovatebot/renovate/blob/45.49.0/lib/modules/manager/npm/post-update/npm.ts) when npm finds no version old enough.

**Bun applications** must declare exact versions. Renovate cannot read `bun.lock`, and `bun install` moves a range to the newest version it allows. Replace each range with the version in `bun.lock` and set `exact = true` under `[install]`. Until then, Renovate skips updates and security fixes that a range already allows. Published libraries should keep their ranges. Those updates never merge themselves.

### Check before adopting

Some setups let one approved update change something else too. The preset cannot detect them, so make each affected package manual.

| Look for | Why |
| --- | --- |
| A package that members of a pnpm workspace declare with different ranges or lock at different versions. Both are listed under `importers` in `pnpm-lock.yaml` | Updating one member can move the others, even across a major |
| A pnpm `catalog:` reference inside `overrides` or `peerDependencies` | Updating the catalog also changes the override or peer range |
| An npm override that starts with `$`, such as `"example-package": "$example-package"` | Updating the dependency also changes the override |

```json
{
  "packageRules": [
    {
      "matchPackageNames": ["example-package"],
      "matchUpdateTypes": ["minor", "patch"],
      "groupName": "dependencies to review",
      "automerge": false
    }
  ]
}
```

Keep `groupName`. Without it, the package stays in the routine PR and stops that whole PR from merging.

For PDM, replace the `matchPackageNames` line with `"matchManagers": ["pep621"]`. This also makes uv projects in the same repository manual.

### What happens

| Update | Result |
| --- | --- |
| Patches from 0.1.0 up and minors from 1.0.0 up, for the managers above | One `routine dependencies` PR each Tuesday, merged when green |
| Minors below 1.0.0, 0.0.x, pre-releases, unusual version formats, peer dependencies, rewritten ranges, npm aliases with a range and packages `uv.lock` holds twice | One `dependencies to review` PR |
| Dependencies installed from a Git tag | One PR each for review, because a tag can move |
| GitHub Actions, including tool versions set in workflows | One PR for review. PR checks rarely exercise release workflows, which hold secrets |
| Runtimes and package managers | One `toolchain` PR for review |
| Container images | One PR for review |
| Majors and package overrides | Wait for approval in the Dependency Dashboard |
| Lockfile refreshes | Off |

- **Merging.** Renovate merges the PR itself instead of using [GitHub auto-merge](https://docs.renovatebot.com/configuration-options/#platformautomerge), which ignores failures in checks that are not required. It never merges in the run that opened the PR.
- **Timing.** PRs open on Tuesdays, Pacific time. Merges can happen on any later run, and the hosted app [may run only once a day](https://docs.renovatebot.com/mend-hosted/job-scheduling/). Where a merge deploys to production, set a wide [`automergeSchedule`](https://docs.renovatebot.com/configuration-options/#automergeschedule), such as `["* 8-16 * * 1-4"]`.
- **Security fixes** open on the next run, any day, each in its own PR. They follow the same merge rules and wait three days, held by a pending `renovate/stability-days` status. The package manager's own age setting can also fail the lockfile update until the fix is old enough. To take a fix sooner, exempt that version in the package manager and merge by hand.
- **Undated releases** from npm, crates.io and PyPI wait for a person.

### When a package breaks

Give it its own PR so the rest can merge. This also works for a large first PR.

```json
{
  "packageRules": [
    { "matchPackageNames": ["example-package"], "groupName": null }
  ]
}
```

To hold it, turn automerge off too. Security PRs ignore dashboard approval, so approval alone does not hold them.

```json
{
  "packageRules": [
    {
      "matchPackageNames": ["example-package"],
      "groupName": null,
      "automerge": false,
      "dependencyDashboardApproval": true
    }
  ]
}
```

### A stricter release age

Set it in both places, or security fixes still merge after three days. Raise the package manager's setting to match. Per-package ages do not apply to security fixes.

```json
{
  "minimumReleaseAge": "7 days",
  "vulnerabilityAlerts": { "minimumReleaseAge": "7 days" }
}
```

## Security and coverage

Keep the dependency graph and Dependabot alerts enabled and give Renovate read access to alerts. Dependabot security updates on the same manifests can open a second PR for the same fix.
[Fixable GitHub alerts](https://docs.renovatebot.com/configuration-options/#vulnerabilityalerts) can open individual PRs on the next run, including majors, without the routine schedule, release age, branch or PR limits, or dashboard approval. In `automerge`, the release age still delays the merge, but not the PR.
Only `automerge` merges PRs. `routine` and `locks` never do. Keep required checks and review in place. Use one version updater per manifest to avoid duplicate PRs.

`automerge` also turns on Renovate's experimental [OSV alerts](https://docs.renovatebot.com/configuration-options/#osvvulnerabilityalerts). They work without Dependabot alerts but do not replace them. They cover direct dependencies with a known fixed version, and need an exact or locked version. They miss GitHub Actions, container images, Bun ranges and transitive packages. The exception is `uv.lock`, where transitive fixes open a PR for review.

The [npm manager](https://docs.renovatebot.com/modules/manager/npm/) covers npm, pnpm and Yarn.
The [Bun manager](https://docs.renovatebot.com/modules/manager/bun/) handles direct updates and lock refreshes. Avoid competing lockfiles beside the same manifest.
[Renovate 45.49.0's Bun manager](https://github.com/renovatebot/renovate/blob/45.49.0/lib/modules/manager/bun/index.ts) lacks targeted transitive remediation.
Audit the resolved tree separately and verify that affected versions actually leave the lockfile.

## Local exceptions

All presets use [`:ignoreModulesAndTests`](https://docs.renovatebot.com/presets-default/#ignoremodulesandtests) to skip installed module directories, vendor trees, examples and common test directories. NuGet keeps test projects in scope.
For deployable examples, copy the preset's [`ignorePaths`](https://docs.renovatebot.com/configuration-options/#ignorepaths) into the consumer and remove `**/examples/**`. Keep other exclusions and any local patterns because this list replaces the inherited list. For NuGet, override `nuget.ignorePaths` separately.

Keep stricter release ages and package rules in the consumer. To stagger a repository, override `schedule` and, for `locks`, `lockFileMaintenance.schedule`.
For example, these local fields move routine updates to Wednesday and retain a seven-day minimum. With `automerge`, use the [stricter example above](#a-stricter-release-age).

```json
{
  "schedule": ["* 1-4 * * 3"],
  "minimumReleaseAge": "7 days",
  "packageRules": [
    { "matchPackageNames": ["example-package"], "minimumReleaseAge": "14 days" }
  ]
}
```

## Validate locally

Run from the repository root with Node 24.24.0 and npm. The test uses the pinned Renovate package's schema and internal functions with local fixtures. The `automerge` tests also run Renovate's extraction, lookup and merge code against a local server that stands in for npm, PyPI and GitHub. Installation skips scripts, so the validator may warn about falling back to JavaScript regular expressions. The patterns in `automerge` work in both engines.

```sh
work=$(mktemp -d) &&
cp -R presets/renovate/. "$work/" &&
(
  cd "$work" &&
  env -i HOME="$work" PATH="$PATH" sh -eu <<'CHECK'
npm install --ignore-scripts --no-save --no-audit --no-fund renovate@45.49.0 ajv@8.17.1 ajv-formats@3.0.1
node_modules/.bin/renovate-config-validator --strict --no-global v1/*.json
node validate.mjs
CHECK
)
```
