import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { calcLimit } from 'renovate/dist/workers/global/limits.js';
import { isScheduledNow } from 'renovate/dist/workers/repository/update/branch/schedule.js';
import { computeInternalChecksStatus } from 'renovate/dist/workers/repository/update/branch/status-checks.js';
import { github, merging, propose } from './automerge-fixtures.mjs';
import { run, tryMerge } from './validate-automerge-merging.mjs';

const manifest = (dependencies, extra = {}) => ({ name: 'app', dependencies, ...extra });
const npm = (dependencies = { stable: '^1.2.0' }, npmrc = 'min-release-age=3\n', extra = { packageManager: 'npm@11.10.0' }) => ({
  'package.json': manifest(dependencies, extra), 'package-lock.json': { lockfileVersion: 3, packages: {} }, '.npmrc': npmrc,
});
const age = 'minimumReleaseAge: 4320\nminimumReleaseAgeStrict: true\n';
const pnpm = (settings = age, dependencies = { stable: '^1.2.0' }, extra = { packageManager: 'pnpm@10.17.0' }) => ({
  'package.json': manifest(dependencies, extra), 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n", 'pnpm-workspace.yaml': `packages: ['packages/*']\n${settings}`,
});
const bun = (dependencies = { stable: '^1.2.0' }, extra) => ({ 'package.json': manifest(dependencies, extra), 'bun.lock': '{}' });
const python = (dependency = 'plain~=1.1', lock = 'uv.lock', extra = '') => ({
  'pyproject.toml': `[project]\nname = "app"\nversion = "1"\nrequires-python = ">=3.12"\ndependencies = ["${dependency}"]\n[build-system]\nrequires = ["hatchling"]\n${extra}`,
  [lock]: lock === 'uv.lock' ? 'version = 1\n' : '[[package]]\nname = "plain"\nversion = "1.1.0"\n',
});
const cargo = { 'Cargo.toml': '[package]\nname = "app"\nversion = "1.0.0"\n[dependencies]\nplain = "1.1.0"\n', 'Cargo.lock': 'version = 4\n', '.cargo/config.toml': '[registry]\nglobal-min-publish-age = "3 days"\n' };

/** The refresh branches of a repository by manager. */
async function refreshes(config, files) {
  const branches = Object.values(await propose(config, files)).filter(branch => branch.isLockFileMaintenance);
  return Object.fromEntries(branches.map(branch => {
    const [{ manager }] = branch.upgrades;
    assert.equal(branch.branchName, `renovate/lock-file-maintenance-${manager}`);
    assert.equal(branch.prTitle, `Lock file maintenance (${manager})`);
    return [manager, branch];
  }));
}

const npmExtra = extra => npm(undefined, undefined, { packageManager: 'npm@11.10.0', ...extra });
const workspaces = { workspaces: ['packages/*'], packageManager: 'npm@11.10.0' };
const siblings = range => ({ 'packages/a/package.json': manifest({ sibling: range, stable: '^1.2.0' }), 'packages/b/package.json': { name: 'sibling' } });
const catalog = range => pnpm(`${age}catalog:\n  stable: '${range}'\n`, { stable: 'catalog:', local: 'workspace:*' });
const source = value => python('plain~=1.1', 'uv.lock', `[tool.uv.sources]\nplain = ${value}\n`);
const devEngines = (...tools) => ({ devEngines: { packageManager: tools.map(([name, version]) => ({ name, version })) } });
const git = 'github:owner/repo#1.0.0';

/** Label, repository, manager and whether its refresh may merge itself. */
export const refreshCases = [
  ['npm', npm(), 'npm', true],
  ['npm, longer age and Windows line endings', npm(undefined, 'fund=false\r\nmin-release-age = 14\r\n'), 'npm', true],
  ['npm workspace with a sibling', { ...npm({}, undefined, workspaces), ...siblings('*') }, 'npm', true],
  ['a package without a lockfile changes nothing', { ...npm(), 'demo/package.json': manifest({ stable: '^1.2.0' }) }, 'npm', true],
  ['pnpm', pnpm(), 'npm', true],
  ['pnpm catalog', catalog('^1.2.0'), 'npm', true],
  ['pnpm workspace with a sibling', { ...pnpm(), ...siblings('workspace:*') }, 'npm', true],
  ['pnpm build script settings', pnpm(undefined, undefined, { packageManager: 'pnpm@10.17.0', pnpm: { onlyBuiltDependencies: ['stable'] } }), 'npm', true],
  ['Bun', bun(), 'bun', true],
  ['uv', python(), 'pep621', true],
  ['uv workspace', { ...python('member', 'uv.lock', '[tool.uv.sources]\nmember = { workspace = true }\n[tool.uv.workspace]\nmembers = ["member"]\n'), 'member/pyproject.toml': '[project]\nname = "member"\nversion = "1"\ndependencies = ["plain~=1.1"]\n' }, 'pep621', true],
  ...['^0.5.1', '~0.5'].flatMap(range => [[`npm "${range}"`, npm({ zero: range }), 'npm', true], [`Bun "${range}"`, bun({ zero: range }), 'bun', true]]),
  ...['1.2.0', '1.2.0-beta.1', '^1', '~1.2', '~1.2.0', 'npm:stable@^1.2.0', 'npm:@scope/stable@1.2.0', 'file:../stable'].flatMap(range => [
    [`npm "${range}"`, npm({ stable: range }), 'npm', true], [`Bun "${range}"`, bun({ stable: range }), 'bun', true],
  ]),
  ...['plain==1.1.0', "plain[extra] == 1.1.0 ; python_version > '3.12'", 'plain~=1.1.0', 'zero~=0.5.1'].map(dependency => [`uv "${dependency}"`, python(dependency), 'pep621', true]),
  ['safe peers and overrides', npmExtra({ peerDependencies: { noisy: '^1.0.0' }, overrides: { noisy: '1.0.0', stable: { zero: '~0.5.1' } }, resolutions: { noisy: '^1.0.0' } }), 'npm', true],
  ['tools that are not in the tree', npmExtra({ engines: { node: '>=24', npm: '>=11.10.0' }, volta: { node: '24.0.0' }, devEngines: { runtime: { name: 'node', version: '>=24' } } }), 'npm', true],

  ...['neverBuiltDependencies', 'patchedDependencies', 'peerDependencyRules'].map(key => [`pnpm ${key}`, pnpm(undefined, undefined, { packageManager: 'pnpm@10.17.0', pnpm: { [key]: {} } }), 'npm', true]),
  ['npm and pnpm in devEngines', npm(undefined, undefined, devEngines(['npm', '^11.10.0'], ['pnpm', '^10.17.0'])), 'npm', true],

  // Renovate does not find the members of a Bun workspace behind these patterns, but Bun does.
  ...[[['packages/*'], true], [['./packages/*'], false], [['packages/a/'], false], [['packages/*', '!packages/b'], false]].flatMap(([patterns, merges]) => [patterns, { packages: patterns }].map(value => [
    `Bun workspaces ${JSON.stringify(value)}`, { ...bun({}, { workspaces: value }), 'packages/a/package.json': manifest({ stable: '^1.2.0' }) }, 'bun', merges,
  ])),
  // Renovate ignores a range in packageManager and picks a version from the lockfile.
  ...['^11.10.0', '>=11.10.0', '12'].map(range => [`npm@${range}`, npm(undefined, undefined, { packageManager: `npm@${range}` }), 'npm', false]),
  ...['^10.17.0', '>=12.3.0', '~11.0.4'].map(range => [`pnpm@${range}`, pnpm(undefined, undefined, { packageManager: `pnpm@${range}` }), 'npm', false]),
  // Renovate reads the last entry and runs the first.
  ['npm twice in devEngines', npm(undefined, undefined, devEngines(['npm', '10.9.0'], ['npm', '11.10.0'])), 'npm', false],
  ['pnpm twice in devEngines', pnpm(undefined, undefined, devEngines(['pnpm', '10.16.0'], ['pnpm', '10.17.0'])), 'npm', false],
  // Ranges that can reach another major, or another minor below 1.0.0.
  ...['>=1.0.0 <2.0.0 || >=3.0.0', '^1.0.0 || *', '1.0.0 - *', '<3.0.0', '^1.2.0 || ^2.0.0', '>=1.2.0', '1', '1.x', '*', '', 'latest', 'npm:stable@*', git, `github:owner/repo#${'a'.repeat(40)}`, 'https://example.com/stable.tgz'].flatMap(range => [
    [`npm "${range}"`, npm({ stable: range }), 'npm', false], [`Bun "${range}"`, bun({ stable: range }), 'bun', false],
  ]),
  ...['0.x', '^0', '~0'].flatMap(range => [[`npm "${range}"`, npm({ zero: range }), 'npm', false], [`Bun "${range}"`, bun({ zero: range }), 'bun', false]]),
  ...['plain>=1.1.0,<4', 'plain @ https://example.com/~user/plain.whl', 'plain>=1.1.0', 'plain', 'plain!=1.1.0', 'plain==1.*', 'zero~=0.5', 'plain<2,>=1.1.0'].map(dependency => [`uv "${dependency}"`, python(dependency), 'pep621', false]),
  // Every place that can change the tree counts, not only dependencies.
  ...['peerDependencies', 'overrides', 'resolutions'].flatMap(field => ['>=1.0.0', git].flatMap(range => [
    [`npm ${field} "${range}"`, npmExtra({ [field]: { x: range } }), 'npm', false], [`Bun ${field} "${range}"`, bun(undefined, { [field]: { x: range } }), 'bun', false],
  ])),
  ...['>=1.0.0', git].flatMap(range => [
    [`pnpm.overrides "${range}"`, pnpm(undefined, undefined, { packageManager: 'pnpm@10.17.0', pnpm: { overrides: { x: range } } }), 'npm', false],
    [`pnpm workspace overrides "${range}"`, pnpm(`${age}overrides:\n  x: '${range}'\n`), 'npm', false],
  ]),
  ['nested npm override', npmExtra({ overrides: { stable: { x: '>=1.0.0' } } }), 'npm', false],
  ['pnpm packageExtensions', pnpm(undefined, undefined, { packageManager: 'pnpm@10.17.0', pnpm: { packageExtensions: {} } }), 'npm', false],
  ['pnpm catalog without an upper bound', catalog('>=1.2.0'), 'npm', false],
  ['Bun catalog without an upper bound', bun({ stable: 'catalog:' }, { catalog: { stable: '>=1.2.0' } }), 'bun', false],
  // pnpm takes a sibling from the registry unless it is declared with workspace:.
  ['pnpm sibling without workspace:', { ...pnpm(undefined, undefined, { ...workspaces, packageManager: 'pnpm@10.17.0' }), ...siblings('*') }, 'npm', false],
  ['uv with several sources', source('[{ url = "https://example.com/plain.whl", marker = "sys_platform == \'linux\'" }, { path = "../plain", marker = "sys_platform != \'linux\'" }]'), 'pep621', false],
  ['uv from a URL', source('{ url = "https://example.com/plain.whl" }'), 'pep621', false],
  ['uv from a Git tag', source('{ git = "https://github.com/owner/repo", tag = "1.0.0" }'), 'pep621', false],
  ['uv from a Git branch', source('{ git = "https://github.com/owner/repo", branch = "main" }'), 'pep621', false],
  // The release age is missing, too short, overruled, or in a place the package manager does not read.
  ...['fund=false\n', 'min-release-age=2\n', '#min-release-age=3\n', 'min-release-age=3\nmin-release-age=0\n', 'min-release-age=3\n"min-release-age"=0\n', 'min-release-age=3\nbefore=2099-01-01\n', 'min-release-age=3\nmin-release-age-exclude[]=stable\n', '[section]\nmin-release-age=3\n'].map(npmrc => [`.npmrc ${JSON.stringify(npmrc)}`, npm(undefined, npmrc), 'npm', false]),
  ['npm, setting only in the parent directory', { '.npmrc': 'min-release-age=3\n', 'web/package.json': manifest({}, { packageManager: 'npm@11.10.0' }), 'web/package-lock.json': { lockfileVersion: 3, packages: {} } }, 'npm', false],
  ['npm, unreadable lockfile without the setting', { ...npm(undefined, ''), 'package-lock.json': {} }, 'npm', false],
  ...['', 'minimumReleaseAge: 1440\nminimumReleaseAgeStrict: true\n', 'minimumReleaseAge: 4320\n'].map(settings => [`pnpm ${JSON.stringify(settings)}`, pnpm(settings), 'npm', false]),
  // The package manager version must enforce the setting. A range counts only when all of it does.
  ...[['npm', npm, ['11.10.0', '11.21.3', '12.0.0'], ['10.9.0', '11.9.9']], ['pnpm', pnpm, ['10.17.0', '11.0.4', '11.10.0', '12.3.0', '13.0.0', '12.30.1+sha512.abc'], ['9.15.0', '10.16.0', '11.0.3', '12.2.9']]].flatMap(([tool, repo, good, bad]) => [
    ...good.map(version => [version, true]), ...bad.map(version => [version, false]),
  ].map(([version, merges]) => [`${tool}@${version}`, repo(undefined, undefined, { packageManager: `${tool}@${version}` }), 'npm', merges])),
  ...[['npm', npm, ['>=11.10.0', '^11.10.0', '12'], ['>=10', '>=7', '11', '11.x', '*']], ['pnpm', pnpm, ['^10.17.0', '^11.0.4', '>=12.3.0'], ['>=10.17.0', '10', '^11.0.0', '12', '>=9']]].flatMap(([tool, repo, good, bad]) => [
    ...good.map(range => [range, true]), ...bad.map(range => [range, false]),
  ].map(([range, merges]) => [`${tool} engines "${range}"`, repo(undefined, undefined, { engines: { [tool]: range } }), 'npm', merges])),
  ['npm without a version', npm(undefined, undefined, {}), 'npm', false],
  ['pnpm without a version', pnpm(undefined, undefined, {}), 'npm', false],
  ['Volta runs an older npm', npmExtra({ volta: { node: '24.0.0', npm: '10.9.0' } }), 'npm', false],
  ['Volta runs an older pnpm', pnpm(undefined, undefined, { packageManager: 'pnpm@10.17.0', volta: { node: '24.0.0', pnpm: '9.15.0' } }), 'npm', false],
  // Not an approved package manager.
  ['Cargo', cargo, 'cargo', false],
  ['PDM', python(undefined, 'pdm.lock'), 'pep621', false],
  ['Yarn', { 'package.json': manifest({ stable: '1.2.0' }), 'yarn.lock': '# yarn lockfile v1\n', '.npmrc': 'min-release-age=3\n' }, 'npm', false],
  ['two lockfiles', { ...npm(), ...pnpm() }, 'npm', false],
];

async function checkWhichMerge(config) {
  for (const [label, files, manager, merges] of refreshCases) {
    const branch = (await refreshes(config, files))[manager];
    assert(branch, label);
    assert.equal(branch.automerge, merges, label);
    // A refresh that needs a person shows a pending release age, so a green status never vouches for one nobody checked.
    assert.equal((await computeInternalChecksStatus(branch)).stabilityStatus, merges ? 'green' : 'yellow', label);
    // Renovate merges it after checks, and review PRs that pile up do not block it.
    assert.equal(branch.platformAutomerge, false, label);
    if (merges) assert.equal(calcLimit(branch.upgrades, 'prConcurrentLimit'), 0, label);
  }
  // Each manager gets its own PR, so one that needs review does not hold the others.
  const mixed = await refreshes(config, { ...cargo, ...bun() });
  assert.deepEqual([mixed.bun.automerge, mixed.cargo.automerge], [true, false]);
}

async function checkSchedule(adopt) {
  const refresh = async overrides => (await refreshes(await adopt('automerge', overrides), bun())).bun;
  const [branch, moved, windowed] = [await refresh(), await refresh({ lockFileMaintenance: { schedule: ['* * * * 4'] } }), await refresh({ automergeSchedule: ['* 8-16 * * 1-4'] })];
  const routine = await adopt('automerge');
  const at = (utc, check) => {
    mock.timers.enable({ apis: ['Date'], now: Date.parse(utc) });
    try { return check(); } finally { mock.timers.reset(); }
  };
  // Refreshes open on Mondays and routine updates on Tuesdays, Pacific time.
  for (const [utc, refreshes, updates, thursday] of [
    ['2026-01-05T07:59Z', false, false, false], ['2026-01-05T08:00Z', true, false, false],
    ['2026-01-06T07:59Z', true, false, false], ['2026-01-06T08:00Z', false, true, false],
    ['2026-07-06T07:00Z', true, false, false], ['2026-01-08T20:00Z', false, false, true],
  ]) {
    assert.deepEqual(at(utc, () => [branch, routine, moved].map(config => isScheduledNow(config))), [refreshes, updates, thursday], utc);
  }
  // A consumer's merge window covers refreshes too. Without one, they merge on any day.
  for (const [utc, inside] of [['2026-01-06T20:00Z', true], ['2026-01-06T06:00Z', false], ['2026-01-09T20:00Z', false]]) {
    mock.timers.enable({ apis: ['Date'], now: Date.parse(utc) });
    assert.equal(await tryMerge(windowed, [run('success')]), inside, utc);
    assert.equal(await tryMerge(branch, [run('success')]), true, utc);
    mock.timers.reset();
  }
}

async function checkMerging(config) {
  const { bun: branch } = await refreshes(config, bun());
  for (const [label, runs, expected] of [['no checks', [], false], ['running', [run(null, 'in_progress')], false], ['failed', [run('success'), run('failure')], false], ['passed', [run('success')], true]]) {
    assert.equal(await tryMerge(branch, runs), expected, label);
  }
  assert.deepEqual(github.statuses, []);
  // Every refresh has the same title. Without this, last week's merged PR would turn automerge off.
  assert.equal(branch.recreateClosed, true);
}

async function checkLocalRules(adopt) {
  const merges = async (overrides, files = bun()) => Object.values(await refreshes(await adopt('automerge', overrides), files))[0]?.automerge;
  const rule = (match, settings = { automerge: false }) => ({ packageRules: [{ ...match, ...settings }] });
  for (const files of [bun(), python()]) assert.equal(await merges({ lockFileMaintenance: { automerge: false } }, files), false);
  assert.equal(await merges({ lockFileMaintenance: { enabled: false } }), undefined);
  assert.equal(await merges(rule({ matchManagers: ['bun'] })), false);
  // A version set in the Renovate config wins over the one in package.json.
  assert.equal(await merges({ constraints: { npm: '10.9.0' } }, npm()), false);
  assert.equal(await merges({ constraints: { npm: '11.10.0' } }, npm(undefined, undefined, {})), true);
  // A refresh would move a package the repository told Renovate to leave alone.
  assert.equal(await merges({ ignoreDeps: ['stable'] }), false);
  assert.equal(await merges(rule({ matchPackageNames: ['stable'] }, { enabled: false })), false);
  // Known gaps. The preset itself sets automerge to false, so it cannot tell when a repository does too. A rule that matches packages does not reach a refresh, so a held package must also be declared as an exact version.
  assert.equal(await merges({ automerge: false }), true);
  assert.deepEqual(merging(await propose(await adopt('automerge', { automerge: false }), bun({ stable: '1.2.0' }))), ['stable']);
  assert.equal(await merges(rule({ matchPackageNames: ['*'] })), true);
  assert.equal(await merges(rule({ matchPackageNames: ['stable'] }, { groupName: null, automerge: false, dependencyDashboardApproval: true })), true);
  // This is the one setting that makes updates, security fixes and refreshes all wait for a person.
  const config = await adopt('automerge', rule({ matchFileNames: ['**'] }));
  for (const alerts of [[], [{ name: 'stable', fixed: '1.2.1' }]]) {
    const branches = Object.values(await propose(config, bun({ stable: '1.2.0' }), { alerts }));
    assert(branches.length > 1 && branches.every(branch => branch.automerge === false));
  }
}

export async function validateRefresh(adopt) {
  const config = await adopt('automerge');
  await checkWhichMerge(config);
  await checkSchedule(adopt);
  await checkMerging(config);
  await checkLocalRules(adopt);
}
