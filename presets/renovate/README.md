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

**Require a CI check on the default branch first.** Use a [ruleset](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-status-checks-to-pass-before-merging) that names a check covering type checks, tests and a build. Renovate waits when a commit has no checks, and when any check is pending or failed. It [counts skipped and neutral checks as passed](https://github.com/renovatebot/renovate/blob/45.49.0/lib/modules/platform/github/index.ts), and it cannot tell a test run from a review bot or a deploy preview. Without a required check, one of those alone could let an untested update merge. A required job that is [skipped by a condition also counts as passed](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks), so the required job must always run its tests or fail.

| Update | What happens |
| --- | --- |
| npm, Cargo and Python patches from 0.1.0 up, and minors from 1.0.0 up | One `routine dependencies` PR each Tuesday, merged when green |
| Minors below 1.0.0, and any 0.0.x update | One `pre-1.0 dependencies` PR for review |
| GitHub Actions | One PR for review, pinned to commit SHAs. PR checks rarely exercise release workflows, which hold secrets |
| Node, Bun, pnpm, Rust, Python and other toolchain pins | One `toolchain` PR for review |
| Container images | One PR for review |
| Any other package source | Separate PRs for review |
| Majors and package overrides | Wait for approval in the Dependency Dashboard |
| Lockfile refreshes | Off. Renovate cannot apply the release age to the [transitive versions](https://docs.renovatebot.com/key-concepts/minimum-release-age/) a refresh selects |

- **Release age.** Every update waits three days. npm, Cargo and Python releases with no publish date wait until someone approves them.
- **Merging.** Renovate merges the PR itself instead of using [GitHub auto-merge](https://docs.renovatebot.com/configuration-options/#platformautomerge), which ignores failures in checks that are not required. It keeps [`ignoreTests`](https://docs.renovatebot.com/configuration-options/#ignoretests) off and never merges in the run that opened the PR.
- **Timing.** PRs open on Tuesdays, Pacific time. The window is the whole day because the hosted app [may run a repository only once a day](https://docs.renovatebot.com/mend-hosted/job-scheduling/). Merges can happen on any later run. Where a merge deploys to production, limit them with [`automergeSchedule`](https://docs.renovatebot.com/configuration-options/#automergeschedule), such as `["* 8-16 * * 1-4"]`, and keep the window wide enough to catch a run.
- **Limits.** The routine PR and security fixes can always open. Other PRs wait while three or more Renovate PRs are open.
- **Bun.** Renovate reads no locked versions from Bun lockfiles, so this preset [raises the range](https://docs.renovatebot.com/configuration-options/#rangestrategy) in `package.json`. Otherwise it would skip updates that the range already allows.

If one package breaks the group, give it its own PR so the rest can merge:

```json
{
  "packageRules": [
    { "matchPackageNames": ["example-package"], "groupName": null }
  ]
}
```

Add `"dependencyDashboardApproval": true` to that rule to hold the package until someone approves it. Remove the rule once the package is fixed. Use the same steps for a large first PR: split out whatever fails and let the rest through.

Security fixes open on the next run, any day, each in its own PR. A fix follows the merge rules in the table, so majors and minors below 1.0.0 wait for a person. The rest merge themselves once green and three days old. Until then a pending `renovate/stability-days` status holds the PR, and a person can merge it sooner.

## Security and coverage

Keep the dependency graph and Dependabot alerts enabled and give Renovate read access to alerts. Dependabot security updates on the same manifests can open a second PR for the same fix.
[Fixable GitHub alerts](https://docs.renovatebot.com/configuration-options/#vulnerabilityalerts) can open individual PRs on the next run, including majors, without the routine schedule, release age, branch or PR limits, or dashboard approval. In `automerge`, the release age still delays the merge, but not the PR.
Only `automerge` merges PRs. `routine` and `locks` never do. Keep required checks and review in place. Use one version updater per manifest to avoid duplicate PRs.

`automerge` also turns on Renovate's experimental [OSV alerts](https://docs.renovatebot.com/configuration-options/#osvvulnerabilityalerts). They work without Dependabot alerts but do not replace them. They cover direct dependencies with a known fixed version, and need an exact or locked version. They miss transitive packages, GitHub Actions, container images and Bun dependencies declared as ranges.

The [npm manager](https://docs.renovatebot.com/modules/manager/npm/) covers npm, pnpm and Yarn.
The [Bun manager](https://docs.renovatebot.com/modules/manager/bun/) handles direct updates and lock refreshes. Avoid competing lockfiles beside the same manifest.
[Renovate 45.49.0's Bun manager](https://github.com/renovatebot/renovate/blob/45.49.0/lib/modules/manager/bun/index.ts) lacks targeted transitive remediation.
Audit the resolved tree separately and verify that affected versions actually leave the lockfile.

## Local exceptions

All presets use [`:ignoreModulesAndTests`](https://docs.renovatebot.com/presets-default/#ignoremodulesandtests) to skip installed module directories, vendor trees, examples and common test directories. NuGet keeps test projects in scope.
For deployable examples, copy the preset's [`ignorePaths`](https://docs.renovatebot.com/configuration-options/#ignorepaths) into the consumer and remove `**/examples/**`. Keep other exclusions and any local patterns because this list replaces the inherited list. For NuGet, override `nuget.ignorePaths` separately.

Keep stricter release ages and package rules in the consumer. To stagger a repository, override `schedule` and, for `locks`, `lockFileMaintenance.schedule`.
For example, these local fields move routine updates to Wednesday and retain a seven-day minimum.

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

Run from the repository root with Node 24.24.0 and npm. The test uses the pinned Renovate package's schema and internal functions with local fixtures. The `automerge` tests also run Renovate's lookup and merge code against a local server that stands in for npm and GitHub. Installation skips scripts, so the validator may warn about falling back to JavaScript regular expressions. The patterns in `automerge` work in both engines.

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
