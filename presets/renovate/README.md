# Opt-in Renovate presets

Choose one [GitHub preset](https://docs.renovatebot.com/config-presets/#github) in the consuming repository's `renovate.json`.
Replace `<commit>` with the reviewed 40-character commit SHA from this repository. Review the diff before changing the pin. `automerge` can [propose new pins](#preset-updates).

```json
{
  "extends": ["github>zaks-io/.github//presets/renovate/v1/routine#<commit>"]
}
```

- **routine** allows branch creation and updates on Tuesdays from 1 to 5 a.m. Pacific. The [schedule](https://docs.renovatebot.com/configuration-options/#schedule) requires a Renovate run in that window. It allows two concurrent routine PRs and two per hour. Only minor and patch updates to `eslint` and `@eslint/js` are grouped together. Major PRs require [Dependency Dashboard approval](https://docs.renovatebot.com/configuration-options/#dependencydashboardapproval). Keep issues available for the dashboard.
- Routine releases wait [three days](https://docs.renovatebot.com/configuration-options/#minimumreleaseage) plus Renovate's default buffer where timestamps exist. Releases without timestamps can proceed. Renovate proposes [GitHub Actions SHA pins](https://docs.renovatebot.com/presets-helpers/#helperspingithubactiondigests) and [supported container digest pins](https://docs.renovatebot.com/presets-docker/#dockerpindigests) on separate branches per dependency and tag.
- **locks** replaces `routine` in the path. It [inherits the same revision](https://docs.renovatebot.com/config-presets/#relative-preset-references) and adds weekly [lockfile refreshes](https://docs.renovatebot.com/configuration-options/#lockfilemaintenance) on separate branches per supported manager. Refreshes run the package manager and can change many transitive dependencies. Check each ecosystem's age controls separately. All presets keep [install scripts disabled](https://docs.renovatebot.com/configuration-options/#ignorescripts) where supported.
- **automerge** replaces `routine` in the path. Each week it opens one PR of safe updates and refreshes lockfiles, then merges both after checks pass. It stands alone and does not extend `routine`. Read the next section before adopting it.

## Automerge

### Before you adopt it

1. **Require a CI check on the default branch.** Use a [ruleset](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-status-checks-to-pass-before-merging) that names a check covering type checks, tests and a build. Renovate waits when there are no checks, or when one is pending or failed, but it [counts skipped and neutral checks as passed](https://github.com/renovatebot/renovate/blob/45.49.0/lib/modules/platform/github/index.ts). It cannot tell a test run from a review bot. GitHub also [accepts a required job that was skipped](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks), so the job must always run its tests or fail.
2. **Set a release age in the package manager, beside every lockfile.** Renovate's three-day wait covers only the versions Renovate selects. The package manager picks the rest, including everything in a lockfile refresh, and can pick a version published minutes ago. A setting in a parent directory does not protect a nested project with its own lockfile.

| Manager | Commit this setting | Needs | Updates merge themselves when | Refreshes merge themselves |
| --- | --- | --- | --- | --- |
| [pnpm](https://pnpm.io/settings/dependency-resolution#minimumreleaseage) | `minimumReleaseAge: 4320` and `minimumReleaseAgeStrict: true` in `pnpm-workspace.yaml` | `>=10.17 <11`, `>=11.0.4 <12` or `>=12.3` | Exact, or in range and locked | Yes |
| [npm](https://docs.npmjs.com/cli/v11/using-npm/config#min-release-age) | `min-release-age=3` in `.npmrc` | 11.10 | Exact, or in range and locked | Yes |
| [Yarn](https://yarnpkg.com/configuration/yarnrc) | `npmMinimalAgeGate: 4320` in `.yarnrc.yml` | 4.10 | Exact only | No |
| [Bun](https://bun.com/docs/pm/cli/install#minimum-release-age) | `minimumReleaseAge = 259200` under `[install]` in `bunfig.toml` | 1.3 | Exact only | Yes |
| [uv](https://docs.astral.sh/uv/reference/settings/#exclude-newer) | `exclude-newer = "3 days"` and `required-version = ">=0.9.17"` under `[tool.uv]` | 0.9.17 | Exact, or in range and locked | Yes |
| [Cargo](https://doc.rust-lang.org/cargo/reference/config.html) | `global-min-publish-age = "3 days"` under `[registry]` in `.cargo/config.toml` | Rust 1.100 | In range and locked | No |
| PDM | None checked here. [Turn automerge off](#check-before-adopting) | | | No |
| Poetry, pip requirements | | | Never | No |

Pin the package manager version in the repository, because older versions ignore these settings. For npm and pnpm, a refresh merges itself only when Renovate can see such a version, in `packageManager`, `devEngines`, `engines` or Renovate's own [`constraints`](https://docs.renovatebot.com/configuration-options/#constraints):

- `packageManager` needs an exact version, such as `npm@11.10.0`. Renovate ignores a range there and picks a version from the lockfile.
- The others also accept a range that starts with `^`, `~` or `>=` and stays inside the versions above. List npm or pnpm only once in `devEngines`.
- Set `constraints` at the top level of `renovate.json`, never inside a package rule. A rule can switch to an older version after the preset has approved the refresh.
- A version set only in Volta, mise or `.tool-versions` does not count.

Write Yarn's value in minutes, because some 4.10 releases read `"3d"` as three minutes. Current pnpm also [rechecks versions already in the lockfile](https://pnpm.io/settings/dependency-resolution#trustlockfile). Bun does not, so do not rely on this elsewhere.

**Bun and uv are on trust.** Renovate can read the npm and pnpm settings, so without them a refresh waits for a person. It cannot read `bunfig.toml` or `[tool.uv]`. If the setting is missing there, a refresh merges releases published minutes ago. Commit it before you adopt the preset.

Without the npm setting, Renovate passes `--before` but [retries without it](https://github.com/renovatebot/renovate/blob/45.49.0/lib/modules/manager/npm/post-update/npm.ts) when npm finds no version old enough.

**Bun applications** must declare exact versions. Renovate cannot read `bun.lock`, and `bun install` moves a range to the newest version it allows. Replace each range with the version in `bun.lock` and set `exact = true` under `[install]`. Until then, Renovate skips updates and security fixes that a range already allows. Published libraries should keep their ranges. Updates that rewrite a range never merge themselves, but a lockfile refresh can.

### Check before adopting

Some setups let one approved update change something else too. The preset cannot detect them, so make each affected package manual.

| Look for | Why |
| --- | --- |
| A package that members of a pnpm workspace declare with different ranges or lock at different versions. Both are listed under `importers` in `pnpm-lock.yaml` | Updating one member can move the others, even across a major |
| A pnpm `catalog:` reference inside `overrides` or `peerDependencies` | Updating the catalog also changes the override or peer range |
| An npm override that starts with `$`, such as `"example-package": "$example-package"` | Updating the dependency also changes the override |

To make a package manual:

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

Check these too. Renovate cannot see them, so a refresh can merge without them being checked:

| Look for | Do this |
| --- | --- |
| `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` | List only exact versions, such as `example-package@1.2.3`. A bare name lifts the release age for every future version. Always write a list, because a single string makes Renovate skip the file, including its catalogs and overrides |
| `packages`, `catalog` and `overrides` in `pnpm-workspace.yaml` | Make `packages:` a list or leave it out, never empty. Quote every value in `catalog` and `overrides`. Otherwise Renovate skips the file but still accepts its release age |
| `packageExtensions` in `pnpm-workspace.yaml` | Use only the version formats [allowed below](#lockfile-refreshes) |
| Workspace members under a [path Renovate ignores](#local-exceptions), such as `examples/` or `tests/` | They share the lockfile, so a refresh moves their packages. Use only the version formats allowed below, or stop ignoring the path |
| `override-dependencies` under `[tool.uv]` | Use only `==` and `~=` |
| Git or URL entries under `[tool.uv.sources]` in the root of a uv workspace | They also apply to members, where Renovate sees an ordinary package. Declare the source in each member that uses it instead |

### What happens

| Update | Result |
| --- | --- |
| Patches from 0.1.0 up and minors from 1.0.0 up, for the managers above | One `routine dependencies` PR each Tuesday, merged when green |
| Minors below 1.0.0, 0.0.x, pre-releases, unusual version formats, peer dependencies, rewritten ranges, npm aliases with a range and packages `uv.lock` holds twice | One `dependencies to review` PR |
| Dependencies installed from a Git tag | One PR each for review, because a tag can move |
| GitHub Actions, including tool versions set in workflows | One PR for review. PR checks rarely exercise release workflows, which hold secrets |
| Runtimes and package managers | One `toolchain` PR for review |
| Container images | One PR for review |
| A newer version of this preset | One PR for review. It [never merges itself](#preset-updates) |
| Majors and package overrides | Wait for approval in the Dependency Dashboard |
| Lockfile refreshes for npm, pnpm, Bun and uv | One PR per manager each Monday, merged when green |
| Lockfile refreshes for other managers, or that [fail a condition](#lockfile-refreshes) | One PR per manager each Monday for review, with a pending `renovate/stability-days` status |

- **Cargo refreshes** open for review because Cargo ignores its age setting before Rust 1.100, but a refresh is still the only way to replace vulnerable indirect crates.
- **Merging.** Renovate merges the PR itself instead of using [GitHub auto-merge](https://docs.renovatebot.com/configuration-options/#platformautomerge), which ignores failures in checks that are not required. It never merges in the run that opened the PR.
- **Timing.** Refreshes open on Mondays and other PRs on Tuesdays, Pacific time, so they rarely make each other out of date. Merges can happen on any later run, and the hosted app [may run only once a day](https://docs.renovatebot.com/mend-hosted/job-scheduling/). Renovate merges only a branch that is up to date and green, so if `main` moves between every two runs, a PR can keep rebasing without merging. Where a merge deploys to production, set a wide [`automergeSchedule`](https://docs.renovatebot.com/configuration-options/#automergeschedule), such as `["* 8-16 * * 1-4"]`. It covers refreshes too. It must include times when Renovate actually runs, or nothing merges.
- **Security fixes** open on the next run, any day, each in its own PR. They follow the same merge rules and wait three days, held by a pending `renovate/stability-days` status. The package manager's own age setting can also fail the lockfile update until the fix is old enough. To take a fix sooner, exempt that version in the package manager and merge by hand.
- **Undated releases** from npm, crates.io and PyPI wait for a person.

### Lockfile refreshes

A refresh moves every package, direct and indirect, to the newest version its range allows. This is what replaces vulnerable indirect packages. The first one can be large.

It merges itself only when Renovate recognizes everything below as safe. Anything else waits for a person.

- **Release age.** npm has one `min-release-age` line of three or more in the `.npmrc` beside the lockfile, with no `before`, `min-release-age-exclude` or `[section]` line. pnpm has both settings from the table. The [package manager version](#before-you-adopt-it) enforces them.
- **Bun workspaces.** No pattern in `workspaces` starts with `./` or `!`, or ends with `/`. Bun updates the members behind such a pattern, but Renovate does not find them.
- **Versions.** Every dependency, peer dependency, override, resolution and catalog entry uses one of these formats:

| Manager | Allowed | Examples that wait |
| --- | --- | --- |
| npm, pnpm, Bun | `1.2.3`, `^1.2.3`, `~1.2.3`, `^0.5.1`, the same behind `npm:name@`, and local references such as `workspace:*` | `>=1.2`, `1.x`, `*`, `^1 \|\| ^2`, `^0`, `latest`, Git and URLs |
| uv | `==1.2.3`, `~=1.2`, `~=0.5.1`, and path or workspace sources | `>=1.2,<2`, `==1.*`, `~=0.5`, Git and URLs |

`uv add` writes `>=1.2`, so most uv projects need changes first. In pnpm and Bun workspaces, declare siblings with `workspace:`, because pnpm can install a plain `"*"` from the registry. A package you [ignore](https://docs.renovatebot.com/configuration-options/#ignoredeps) or disable in Renovate also makes refreshes wait, because a refresh would move it.

These formats keep each direct dependency within one major, or one minor below 1.0.0. They do not cover indirect packages. A parent package can declare any range it likes, so a refresh can bring in a new major of something you never declared.

### Turn merging off

| To stop | Add |
| --- | --- |
| Lockfile refreshes | `"lockFileMaintenance": { "automerge": false }` |
| Everything, including security fixes | `"packageRules": [{ "matchFileNames": ["**"], "automerge": false }]` |

A top-level `"automerge": false` stops nothing. The preset already sets it and then allows specific updates, so it cannot tell that you set it too. A rule with `"matchPackageNames": ["*"]` stops updates but not refreshes, because a refresh has no package name.

### When a package breaks

Give it its own PR so the rest can merge. This also works for a large first PR.

```json
{
  "packageRules": [
    { "matchPackageNames": ["example-package"], "groupName": null }
  ]
}
```

### Hold a package

Use this for packages that need a person every time, such as login, payment and database packages. It takes two steps, because a package rule does not reach a [lockfile refresh](#lockfile-refreshes).

1. **Declare an exact version** everywhere the package appears, including every workspace member and catalog. A refresh moves any range, in every manager. Write `"1.2.3"` in `package.json`, `==1.2.3` for uv and `=1.2.3` in `Cargo.toml`.
2. **Turn automerge off.** Security PRs ignore dashboard approval, so approval alone does not hold them.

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

An exact version holds only the copy you declare. If another package also depends on it, that package can bring in a second, newer copy. Pin that too, with `overrides` for npm, pnpm and Bun or [`constraint-dependencies`](https://docs.astral.sh/uv/reference/settings/#constraint-dependencies) for uv. The held package's own dependencies still move. If they must not, make refreshes manual:

```json
{
  "lockFileMaintenance": { "automerge": false }
}
```

### A stricter release age

Set it in both places, or security fixes still merge after three days. Raise the package manager's setting too. Lockfile refreshes follow only that one, so without it they still take three-day-old releases. Per-package ages do not apply to security fixes or refreshes.

```json
{
  "minimumReleaseAge": "7 days",
  "vulnerabilityAlerts": { "minimumReleaseAge": "7 days" }
}
```

### Preset updates

`automerge` also opens a PR when a file under `presets/renovate/v1/` has changed on `main` since the commit you pinned. The PR moves the pin of every preset from this repository in the same config file and links the comparison between the old and new commit. Read that comparison before merging, because it can change what merges itself.

- **Where it looks.** `renovate.json` and `renovate.json5`, at the repository root or in `.github/`. It ignores other Renovate config files, short SHAs, tags and branches.
- **When it opens.** On Tuesdays, like other updates. Changes to other files here, such as this README, do not open one, unless at least 300 files changed. GitHub's list stops there. While the PR is open, any new commit on `main` updates it.
- **Merging.** It has its own branch, outside every group, and waits for a person. Global settings cannot merge it, and neither can a rule that only sets `automerge: true`. Your own rules run last, though. A rule that matches it and sets `automerge: true` can still merge it if the rule also sets `automergeSchedule` or `platformAutomerge: true`. With `automergeType: "branch"`, the PR may never open. Add `"matchDatasources": ["!custom.renovate-preset"]` to every broad rule that sets `automerge: true`.
- **Requirements.** If you set [`enabledManagers`](https://docs.renovatebot.com/configuration-options/#enabledmanagers), include `custom.regex`. Self-hosted Renovate needs a github.com token, because GitHub limits anonymous API requests.

Repositories that use only `routine` or `locks` do not get these PRs. Neither does a repository whose pin is older than this feature, so make the first move by hand.

## Security and coverage

Keep the dependency graph and Dependabot alerts enabled and give Renovate read access to alerts. Dependabot security updates on the same manifests can open a second PR for the same fix.
[Fixable GitHub alerts](https://docs.renovatebot.com/configuration-options/#vulnerabilityalerts) can open individual PRs on the next run, including majors, without the routine schedule, release age, branch or PR limits, or dashboard approval. In `automerge`, the release age still delays the merge, but not the PR.
Only `automerge` merges PRs. `routine` and `locks` never do. Keep required checks and review in place. Use one version updater per manifest to avoid duplicate PRs.

`automerge` also turns on Renovate's experimental [OSV alerts](https://docs.renovatebot.com/configuration-options/#osvvulnerabilityalerts). They work without Dependabot alerts but do not replace them. They cover direct dependencies with a known fixed version, and need an exact or locked version. They miss GitHub Actions, container images, Bun ranges and transitive packages. The exception is `uv.lock`, where transitive fixes open a PR for review.

The [npm manager](https://docs.renovatebot.com/modules/manager/npm/) covers npm, pnpm and Yarn.
The [Bun manager](https://docs.renovatebot.com/modules/manager/bun/) handles direct updates and lock refreshes. Avoid competing lockfiles beside the same manifest.
Renovate 45.49.0 has no targeted fixes for indirect npm, pnpm, Yarn or [Bun](https://github.com/renovatebot/renovate/blob/45.49.0/lib/modules/manager/bun/index.ts) packages. The weekly refresh in `automerge` and `locks` picks up a fix only if it is old enough and every parent's range allows it. For a faster fix, tick the refresh in the Dependency Dashboard.
Audit the resolved tree separately and verify that affected versions actually leave the lockfile.

## Local exceptions

All presets use [`:ignoreModulesAndTests`](https://docs.renovatebot.com/presets-default/#ignoremodulesandtests) to skip installed module directories, vendor trees, examples and common test directories. NuGet keeps test projects in scope.
For deployable examples, copy the preset's [`ignorePaths`](https://docs.renovatebot.com/configuration-options/#ignorepaths) into the consumer and remove `**/examples/**`. Keep other exclusions and any local patterns because this list replaces the inherited list. For NuGet, override `nuget.ignorePaths` separately.

Keep stricter release ages and package rules in the consumer. To stagger a repository, override `schedule` and, for `locks` and `automerge`, `lockFileMaintenance.schedule`. Keep the two on different days.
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

`check-refresh-age.mjs` is a separate check that a refresh respects the release age. It runs Renovate's refresh with the real package managers on your `PATH` against a local registry, and proves that the same refresh takes younger releases without the setting. Run it after the command above when you change the refresh rule, the Renovate version or a minimum version in the table.

```sh
(cd "$work" && node check-refresh-age.mjs npm pnpm bun uv)
```
