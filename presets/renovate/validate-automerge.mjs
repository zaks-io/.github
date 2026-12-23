import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { calcLimit } from 'renovate/dist/workers/global/limits.js';
import { isScheduledNow } from 'renovate/dist/workers/repository/update/branch/schedule.js';
import { branchify, bunRepo, extract, merging, names, pnpmRepo, propose, withServer } from './automerge-fixtures.mjs';
import { validateMerging } from './validate-automerge-merging.mjs';
import { validatePins } from './validate-automerge-pins.mjs';
import { validateRefresh } from './validate-automerge-refresh.mjs';

const routineGroup = 'routine-dependencies';

function checkSettings(config, routine) {
  for (const key of ['timezone', 'minimumReleaseAge', 'internalChecksFilter', 'ignoreScripts', 'ignorePlugins', 'ignorePaths', 'automerge', 'dependencyDashboard']) {
    assert.deepEqual(config[key], routine[key], key);
  }
  assert.equal(config.platformAutomerge, false);
  assert.equal(config.ignoreTests, false);
  // False would make Renovate skip merging whenever it runs outside the schedule.
  assert.equal(config.updateNotScheduled, true);
  assert.equal(config.osvVulnerabilityAlerts, true);
  assert.equal(config.vulnerabilityAlerts.automerge, undefined);
  // Automerge is an allowlist: no rule may turn it on without naming managers, registries, dependency types and versions.
  const allowed = config.packageRules.filter(rule => rule.automerge);
  const isRefresh = rule => rule.matchUpdateTypes?.includes('lockFileMaintenance');
  const refresh = allowed.filter(isRefresh);
  assert.deepEqual(refresh.map(rule => [rule.matchUpdateTypes, rule.matchManagers, rule.matchJsonata.length]), [[['lockFileMaintenance'], ['npm', 'bun'], 1], [['lockFileMaintenance'], ['pep621'], 1]]);
  const on = allowed.filter(rule => !isRefresh(rule));
  assert.equal(on.length, 2);
  for (const rule of on) {
    assert.deepEqual(rule.matchManagers, ['npm', 'bun', 'cargo', 'pep621']);
    for (const key of ['matchDatasources', 'matchDepTypes', 'matchUpdateTypes', 'matchCurrentVersion', 'matchJsonata']) assert(rule[key]?.length, key);
  }
  for (const [utc, allowed] of [['2026-01-06T07:59Z', false], ['2026-01-06T08:00Z', true], ['2026-01-07T07:59Z', true], ['2026-01-07T08:00Z', false]]) {
    mock.timers.enable({ apis: ['Date'], now: Date.parse(utc) });
    assert.equal(isScheduledNow(config), allowed, utc);
    mock.timers.reset();
  }
}

// Every kind of dependency Renovate can extract here. Only the ones named lib-* may merge themselves.
const everything = {
  'package.json': {
    name: 'app', packageManager: 'pnpm@10.0.0', engines: { node: '24.0.0', vscode: '1.0.0' }, volta: { yarn: '4.1.0' },
    devEngines: { runtime: { name: 'node', version: '24.0.0' }, packageManager: { name: 'pnpm', version: '10.0.0' } },
    dependencies: { 'lib-npm': '1.0.0', deno: '2.0.0', bun: '1.0.0', 'git-npm': 'github:owner/repo#1.0.0' }, devDependencies: { 'lib-npm-dev': '1.0.0' },
    optionalDependencies: { 'lib-npm-optional': '1.0.0' }, peerDependencies: { peer: '1.0.0' },
    overrides: { override: '1.0.0' }, resolutions: { resolution: '1.0.0' }, pnpm: { overrides: { 'pnpm-override': '1.0.0' } },
  },
  'pnpm-workspace.yaml': 'packages: []\ncatalog:\n  lib-catalog: 1.0.0\noverrides:\n  workspace-override: 1.0.0\n',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  'web/package.json': { name: 'web', packageManager: 'bun@1.3.0', dependencies: { 'lib-bun': '1.0.0', 'bun-range': '^1.0.0', 'git-bun': 'github:owner/repo#1.0.0' }, catalog: { 'lib-bun-catalog': '1.0.0' } },
  'web/bun.lock': '{}',
  'Cargo.toml': '[package]\nname = "app"\nversion = "1.0.0"\n[dependencies]\nlib-crate = "1.0.0"\ncrate-manifest = "1.0.0"\ngit-crate = { git = "https://github.com/owner/repo", tag = "1.0.0" }\n[dev-dependencies]\nlib-crate-dev = "1.0.0"\n[build-dependencies]\nlib-crate-build = "1.0.0"\n',
  'pyproject.toml': '[project]\nname = "app"\nversion = "1"\nrequires-python = "==3.13.0"\ndependencies = ["lib-python==1.0.0", "uv==1.0.0", "git-python"]\n[tool.uv.sources]\ngit-python = { git = "https://github.com/owner/repo", tag = "1.0.0" }\n[dependency-groups]\ndev = ["lib-python-dev==1.0.0", "pip==1.0.0", "pdm==1.0.0", "pipenv==1.0.0", "hatch==1.0.0"]\n[build-system]\nrequires = ["build-backend==1.0.0"]\n',
  'uv.lock': 'version = 1\n',
  'requirements.txt': 'requirement==1.0.0\n',
  '.github/workflows/ci.yml': 'jobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4.0.0\n      - uses: cloudflare/wrangler-action@v3.0.0\n        with:\n          wranglerVersion: "4.1.0"\n',
  '.tool-versions': 'poetry 2.1.0\nnodejs 24.0.0\n',
  '.prototools': 'yarn = "4.1.0"\n',
  '.nvmrc': '24.0.0\n',
  'rust-toolchain.toml': '[toolchain]\nchannel = "1.90.0"\n',
  Dockerfile: 'FROM debian:12.1\nCOPY --from=node:24.0.0 /x /x\n',
};

async function checkCategories(adopt) {
  const config = await adopt('automerge');
  const packageFiles = await extract(config, everything);
  // Give every extracted dependency the same safe-looking patch, so only the preset decides what merges.
  for (const { deps } of Object.values(packageFiles).flat()) {
    for (const dep of deps) {
      // Cargo reads "1.0.1" as a range, so a changed Cargo.toml does not name an exact version.
      const locked = dep.datasource === 'crate' && dep.depName !== 'crate-manifest';
      Object.assign(dep, {
        currentVersion: '1.0.0', skipReason: undefined, enabled: undefined,
        updates: [{ updateType: 'patch', newVersion: '1.0.1', newValue: dep.currentValue?.startsWith('==') ? '==1.0.1' : '1.0.1', newMajor: 1, isLockfileUpdate: locked || undefined }],
      });
    }
  }
  const range = packageFiles.bun.flatMap(({ deps }) => deps).find(dep => dep.depName === 'bun-range');
  range.updates[0].newValue = '^1.0.1';
  const branches = await branchify(config, packageFiles);
  const members = name => [...new Set(branches[name].upgrades.map(upgrade => upgrade.depName))].sort();
  assert.equal(branches[routineGroup].automerge, true);
  assert.deepEqual(members(routineGroup), merging(branches));
  assert.deepEqual(merging(branches), [
    'lib-bun', 'lib-bun-catalog', 'lib-catalog', 'lib-crate', 'lib-crate-build', 'lib-crate-dev',
    'lib-npm', 'lib-npm-dev', 'lib-npm-optional', 'lib-python', 'lib-python-dev',
  ]);
  assert.deepEqual(members('dependencies-to-review'), ['build-backend', 'bun-range', 'crate-manifest', 'peer', 'requirement']);
  assert.deepEqual(members('dependency-overrides'), ['override', 'pnpm-override', 'resolution', 'workspace-override']);
  assert.equal(branches['dependency-overrides'].dependencyDashboardApproval, true);
  // The node image moves with the other Node pins.
  assert.deepEqual(members('container-images'), ['debian']);
  assert(members('github-actions').includes('wrangler'));
  assert(members('github-actions').includes('actions/checkout'));
  const toolchain = branches.toolchain.upgrades;
  for (const tool of ['bun', 'deno', 'hatch', 'node', 'pdm', 'pip', 'pipenv', 'pnpm', 'poetry', 'python', 'rust', 'uv', 'yarn']) assert(members('toolchain').includes(tool), tool);
  for (const depType of ['engines', 'packageManager', 'volta', 'devEngines.runtime', 'devEngines.packageManager', 'requires-python']) {
    assert(toolchain.some(upgrade => upgrade.depType === depType), depType);
  }
  // Refreshes open for every manager with a lockfile. None may merge here, because each has Git dependencies, no release age or an unsupported tool.
  const refreshes = Object.values(branches).filter(branch => branch.isLockFileMaintenance);
  assert.deepEqual(refreshes.map(branch => [branch.upgrades[0].manager, branch.automerge]).sort(), [['bun', false], ['cargo', false], ['npm', false], ['pep621', false]]);
}

async function checkVersions(adopt) {
  const config = await adopt('automerge');
  const files = pnpmRepo(
    { stable: '^1.2.0', zero: '^0.5.1', tiny: '0.0.3', noisy: '1.0.0', beta: '1.0.0-beta.1', inside: '1.0.0', outside: '1.0.0', undated: '1.0.0' },
    { stable: '1.2.0', zero: '0.5.1' },
  );
  const branches = await propose(config, files);
  const routine = branches[routineGroup];
  assert.equal(routine.automerge, true);
  assert.equal(routine.prTitle, 'Update routine dependencies');
  assert.equal(calcLimit(routine.upgrades, 'prConcurrentLimit'), 0);
  assert.equal(calcLimit(routine.upgrades, 'branchConcurrentLimit'), 0);
  // Releases that are too new or undated stay pending instead of joining the group.
  const ready = routine.upgrades.filter(upgrade => !upgrade.pendingChecks).map(upgrade => `${upgrade.depName}@${upgrade.newVersion}`).sort();
  assert.deepEqual(ready, ['noisy@1.1.0', 'outside@1.0.1', 'stable@1.9.0', 'zero@0.5.3']);
  assert(!Object.values(branches).some(branch => branch.upgrades.some(upgrade => ['inside', 'undated'].includes(upgrade.depName) && !upgrade.pendingChecks)));
  assert.deepEqual(names(branches['dependencies-to-review']), ['beta@1.1.0', 'tiny@0.0.4', 'zero@0.6.0']);
  assert.equal(branches['stable-2.x'].dependencyDashboardApproval, true);
  assert.equal(branches['stable-2.x'].automerge, false);

  // A rewritten range lets the install pick a newer version than Renovate chose, so it never merges itself.
  const tilde = await propose(config, pnpmRepo({ stable: '~1.2.0' }, { stable: '1.2.0' }));
  assert.equal(tilde['dependencies-to-review'].upgrades[0].newValue, '~1.9.0');
  assert.deepEqual(merging(tilde), []);
  assert.deepEqual(merging(await propose(config, bunRepo({ stable: '^1.2.0', zero: '^0.5.1' }))), []);
  assert.deepEqual(merging(await propose({ ...config, rangeStrategy: 'bump' }, bunRepo({ stable: '^1.2.0' }))), []);
  const yarn = range => ({
    'package.json': { name: 'app', dependencies: { stable: range } },
    'yarn.lock': `# yarn lockfile v1\n\nstable@${range}:\n  version "1.2.0"\n  resolved "https://example.com/stable-1.2.0.tgz#0"\n`,
  });
  const yarnRange = await propose(config, yarn('^1.2.0'));
  assert.deepEqual(names(yarnRange['dependencies-to-review']), ['stable@1.9.0']);
  assert.deepEqual(merging(yarnRange), []);
  assert.deepEqual(merging(await propose(config, yarn('1.2.0'))), ['stable']);
  // Renovate updates an alias by its real name, so npm resolves an aliased range by itself.
  const alias = range => ({
    'package.json': { name: 'app', dependencies: { stable: '^1.2.0', alias: `npm:stable@${range}` } },
    'package-lock.json': { name: 'app', lockfileVersion: 3, packages: { '': {}, 'node_modules/stable': { version: '1.2.0' }, 'node_modules/alias': { name: 'stable', version: '1.2.0' } } },
  });
  assert.deepEqual(merging(await propose(config, alias('*'))), ['stable']);
  assert.deepEqual(merging(await propose(config, alias('1.2.0'))), ['alias', 'stable']);
  const exact = await propose(config, bunRepo({ stable: '1.2.0', zero: '0.5.1' }));
  assert.deepEqual(names(exact[routineGroup]), ['stable@1.9.0', 'zero@0.5.3']);

  // PEP 440 epochs and pre-releases sort in ways a leading digit does not show.
  const python = await propose(config, {
    'pyproject.toml': '[project]\nname = "app"\nversion = "1"\ndependencies = ["epoch==1!0.5.1", "epochpatch==1!0.0.1", "candidate==1.0.0rc1", "newepoch==1.0.0", "plain==1.1.0"]\n',
    'uv.lock': 'version = 1\n',
  });
  assert.deepEqual(names(python[routineGroup]), ['plain@1.1.1']);
  assert.deepEqual(names(python['dependencies-to-review']), ['candidate@1.0.0', 'epoch@1!0.6.0', 'epochpatch@1!0.0.2', 'newepoch@1!1.0.1']);
  const locked = version => `[[package]]\nname = "plain"\nversion = "${version}"\nsource = { registry = "https://pypi.org/simple" }\n`;
  const uv = (lock, dependencies = '"plain>=1.0.0"') => ({ 'pyproject.toml': `[project]\nname = "app"\nversion = "1"\ndependencies = [${dependencies}]\n`, 'uv.lock': `version = 1\n${lock}` });
  assert.deepEqual(merging(await propose(config, uv(locked('1.1.0')))), ['plain']);
  assert.deepEqual(merging(await propose(config, uv(locked('1.1.0') + locked('1.0.0')))), []);
  const markers = `"plain==1.1.0; sys_platform == 'win32'", "plain>=1.0.0; sys_platform != 'win32'"`;
  assert.deepEqual(merging(await propose(config, uv(locked('1.1.0') + locked('1.0.0'), markers))), []);
  // A lockfile-only update leaves the declared range alone, so the new version itself must be checked.
  const epochInRange = await propose(config, JSON.parse(JSON.stringify(uv(locked('1.0.0'))).replaceAll('plain', 'newepoch')));
  assert.deepEqual(names(epochInRange['dependencies-to-review']), ['newepoch@1!1.0.1']);
  assert.deepEqual(merging(epochInRange), []);
}

async function checkLocalRules(adopt) {
  const files = pnpmRepo({ stable: '1.2.0', noisy: '1.0.0' }, {});
  const split = { matchPackageNames: ['noisy'], groupName: null };
  const hold = { ...split, automerge: false, dependencyDashboardApproval: true };
  const alerts = [{ name: 'noisy', fixed: '1.1.0' }];
  for (const [rule, held] of [[split, false], [hold, true]]) {
    const config = await adopt('automerge', { packageRules: [rule] });
    const branches = await propose(config, files);
    assert.deepEqual(names(branches[routineGroup]), ['stable@1.9.0']);
    const own = Object.values(branches).find(branch => names(branch).includes('noisy@1.1.0'));
    assert.deepEqual([own.upgrades.length, own.automerge, own.dependencyDashboardApproval], [1, !held, held]);
    // Security PRs ignore dashboard approval, so only `automerge: false` holds the merge.
    const fix = (await propose(config, files, { alerts }))['npm-noisy-vulnerability'];
    assert.deepEqual([fix.automerge, fix.dependencyDashboardApproval], [!held, false]);
  }
  // Making a package manual must move it out of the routine group, or it holds the whole group.
  const manual = { matchUpdateTypes: ['minor', 'patch'], groupName: 'dependencies to review', automerge: false };
  const config = await adopt('automerge', { packageRules: [{ ...manual, matchPackageNames: ['noisy'] }] });
  const branches = await propose(config, files);
  assert.equal(branches[routineGroup].automerge, true);
  assert.deepEqual(names(branches['dependencies-to-review']), ['noisy@1.1.0']);
  assert.deepEqual(merging(branches), ['stable']);
  assert.equal((await propose(config, files, { alerts }))['npm-noisy-vulnerability'].automerge, false);
  const pdm = await adopt('automerge', { packageRules: [{ ...manual, matchManagers: ['pep621'] }] });
  const mixed = { ...files, 'pyproject.toml': '[project]\nname = "app"\nversion = "1"\ndependencies = ["plain==1.1.0"]\n', 'pdm.lock': '[[package]]\nname = "plain"\nversion = "1.1.0"\n' };
  assert.deepEqual(merging(await propose(await adopt('automerge'), mixed)), ['noisy', 'plain', 'stable']);
  assert.deepEqual(merging(await propose(pdm, mixed)), ['noisy', 'stable']);
  const week = await adopt('automerge', {
    minimumReleaseAge: '7 days', vulnerabilityAlerts: { minimumReleaseAge: '7 days' },
    packageRules: [{ matchPackageNames: ['noisy'], minimumReleaseAge: '14 days' }],
  });
  const slow = await propose(week, files, { alerts });
  assert.equal(slow[routineGroup].upgrades[0].minimumReleaseAge, '7 days');
  assert.equal(slow['npm-noisy-vulnerability'].minimumReleaseAge, '7 days');
}

export async function validateAutomerge(adopt) {
  checkSettings(await adopt('automerge'), await adopt('routine'));
  await withServer(async () => {
    await checkCategories(adopt);
    await checkVersions(adopt);
    await checkLocalRules(adopt);
    await validateMerging(adopt);
    await validateRefresh(adopt);
    await validatePins(adopt);
  });
}
