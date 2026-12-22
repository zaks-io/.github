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
- **locks** replaces `routine` in the path. It [inherits the same revision](https://docs.renovatebot.com/config-presets/#relative-preset-references) and adds weekly [lockfile refreshes](https://docs.renovatebot.com/configuration-options/#lockfilemaintenance) on separate branches per supported manager. Refreshes run the package manager and can change many transitive dependencies. Check each ecosystem's age controls separately. Both presets keep [install scripts disabled](https://docs.renovatebot.com/configuration-options/#ignorescripts) where supported.

## Security and coverage

Keep the dependency graph and Dependabot alerts enabled and give Renovate read access to alerts.
[Fixable GitHub alerts](https://docs.renovatebot.com/configuration-options/#vulnerabilityalerts) can open individual PRs on the next run, including majors, without the routine schedule, release age, branch or PR limits, or dashboard approval.
Neither preset automerges. Keep required checks and review in place. Use one version updater per manifest to avoid duplicate PRs.

The [npm manager](https://docs.renovatebot.com/modules/manager/npm/) covers npm, pnpm and Yarn.
The [Bun manager](https://docs.renovatebot.com/modules/manager/bun/) handles direct updates and lock refreshes. Avoid competing lockfiles beside the same manifest.
[Renovate 45.49.0's Bun manager](https://github.com/renovatebot/renovate/blob/45.49.0/lib/modules/manager/bun/index.ts) lacks targeted transitive remediation.
Audit the resolved tree separately and verify that affected versions actually leave the lockfile.

## Local exceptions

Both presets use [`:ignoreModulesAndTests`](https://docs.renovatebot.com/presets-default/#ignoremodulesandtests) to skip installed module directories, vendor trees, examples and common test directories. NuGet keeps test projects in scope.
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

Run from the repository root with Node 24.24.0 and npm. The test uses the pinned Renovate package's schema and internal functions with local fixtures. Installation skips scripts, so the validator may warn about falling back to JavaScript regular expressions. These presets define no custom regexes.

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
