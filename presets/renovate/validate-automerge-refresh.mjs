import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { calcLimit } from 'renovate/dist/workers/global/limits.js';
import { isScheduledNow } from 'renovate/dist/workers/repository/update/branch/schedule.js';
import { computeInternalChecksStatus } from 'renovate/dist/workers/repository/update/branch/status-checks.js';
import { github, propose } from './automerge-fixtures.mjs';
import { run, tryMerge } from './validate-automerge-merging.mjs';

const manifest = (dependencies, extra = {}) => ({ name: 'app', dependencies, ...extra });
const npm = (dependencies = { stable: '^1.2.0' }, npmrc = 'min-release-age=3\n') => ({
  'package.json': manifest(dependencies), 'package-lock.json': { lockfileVersion: 3, packages: {} }, '.npmrc': npmrc,
});
const pnpm = (settings = 'minimumReleaseAge: 4320\nminimumReleaseAgeStrict: true\n', dependencies = { stable: '^1.2.0' }) => ({
  'package.json': manifest(dependencies), 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n", 'pnpm-workspace.yaml': `packages: ['packages/*']\n${settings}`,
});
const bun = (dependencies = { stable: '^1.2.0' }) => ({ 'package.json': manifest(dependencies), 'bun.lock': '{}' });
const python = (dependency = 'plain>=1.1.0,<2', lock = 'uv.lock', extra = '') => ({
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

async function checkWhichMerge(config) {
  const workspace = { ...npm(), 'package.json': manifest({}, { workspaces: ['packages/*'] }), 'packages/a/package.json': manifest({ stable: '^1.2.0' }) };
  const catalog = range => pnpm(`minimumReleaseAge: 4320\nminimumReleaseAgeStrict: true\ncatalog:\n  stable: '${range}'\n`, { stable: 'catalog:', local: 'workspace:*' });
  const source = value => python('plain', 'uv.lock', `[tool.uv.sources]\nplain = ${value}\n`);
  for (const [label, files, manager, merges] of [
    ['npm', npm(), 'npm', true],
    ['npm, longer age and Windows line endings', npm(undefined, 'fund=false\r\nmin-release-age = 14\r\n'), 'npm', true],
    ['npm workspace', workspace, 'npm', true],
    ['a package without a lockfile changes nothing', { ...npm(), 'demo/package.json': manifest({ stable: '^1.2.0' }) }, 'npm', true],
    ['pnpm', pnpm(), 'npm', true],
    ['pnpm catalog', catalog('^1.2.0'), 'npm', true],
    ['Bun', bun(), 'bun', true],
    ['uv', python(), 'pep621', true],
    ['uv, upper bound first', python('plain<2,>=1.1.0'), 'pep621', true],
    ['uv workspace member', source('{ workspace = true }'), 'pep621', true],
    // The release age is missing, too short, or in a place the package manager does not read.
    ['npm without the setting', npm(undefined, 'fund=false\n'), 'npm', false],
    ['npm, two days', npm(undefined, 'min-release-age=2\n'), 'npm', false],
    ['npm, setting commented out', npm(undefined, '#min-release-age=3\n'), 'npm', false],
    ['npm, setting only in the parent directory', { '.npmrc': 'min-release-age=3\n', 'web/package.json': manifest({}), 'web/package-lock.json': { lockfileVersion: 3, packages: {} } }, 'npm', false],
    ['npm, unreadable lockfile without the setting', { ...npm(undefined, ''), 'package-lock.json': {} }, 'npm', false],
    ['pnpm without the setting', pnpm(''), 'npm', false],
    ['pnpm, one day', pnpm('minimumReleaseAge: 1440\nminimumReleaseAgeStrict: true\n'), 'npm', false],
    ['pnpm, not strict', pnpm('minimumReleaseAge: 4320\n'), 'npm', false],
    // Not an approved package manager.
    ['Cargo', cargo, 'cargo', false],
    ['PDM', python(undefined, 'pdm.lock'), 'pep621', false],
    ['Yarn', { 'package.json': manifest({ stable: '1.2.0' }), 'yarn.lock': '# yarn lockfile v1\n', '.npmrc': 'min-release-age=3\n' }, 'npm', false],
    ['two lockfiles', { ...npm(), ...pnpm() }, 'npm', false],
    // The refresh could cross a major or pull new code from Git.
    ...['>=1.2.0', '*', '', 'latest', 'github:owner/repo#1.0.0'].map(range => [`npm range "${range}"`, npm({ stable: range }), 'npm', false]),
    ['pnpm catalog without an upper bound', catalog('>=1.2.0'), 'npm', false],
    ['Bun without an upper bound', bun({ stable: '>=1.2.0' }), 'bun', false],
    ...['plain>=1.1.0', 'plain', 'plain!=1.1.0'].map(dependency => [`uv "${dependency}"`, python(dependency), 'pep621', false]),
    ['uv from Git', source('{ git = "https://github.com/owner/repo", tag = "1.0.0" }'), 'pep621', false],
  ]) {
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
  const merges = async overrides => (await refreshes(await adopt('automerge', overrides), bun())).bun?.automerge;
  assert.equal(await merges({ lockFileMaintenance: { automerge: false } }), false);
  assert.equal(await merges({ lockFileMaintenance: { enabled: false } }), undefined);
  assert.equal(await merges({ packageRules: [{ matchManagers: ['bun'], automerge: false }] }), false);
  // Known gap: a rule for one package does not reach the refresh, so a held package must also be declared as an exact version.
  assert.equal(await merges({ packageRules: [{ matchPackageNames: ['stable'], groupName: null, automerge: false, dependencyDashboardApproval: true }] }), true);
}

export async function validateRefresh(adopt) {
  const config = await adopt('automerge');
  await checkWhichMerge(config);
  await checkSchedule(adopt);
  await checkMerging(config);
  await checkLocalRules(adopt);
}
