import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setPlatformApi } from 'renovate/dist/modules/platform/index.js';
import platforms from 'renovate/dist/modules/platform/api.js';
import { platformScmImpls } from 'renovate/dist/modules/platform/scm.js';
import { getBranchStatus } from 'renovate/dist/modules/platform/github/index.js';
import { setBaseUrl } from 'renovate/dist/util/http/github.js';
import { calcLimit } from 'renovate/dist/workers/global/limits.js';
import { fetchUpdates } from 'renovate/dist/workers/repository/process/fetch.js';
import { detectVulnerabilityAlerts } from 'renovate/dist/workers/repository/init/vulnerability.js';
import { isScheduledNow } from 'renovate/dist/workers/repository/update/branch/schedule.js';
import { computeInternalChecksStatus } from 'renovate/dist/workers/repository/update/branch/status-checks.js';
import { checkAutoMerge } from 'renovate/dist/workers/repository/update/pr/automerge.js';
import { branchifyUpgrades } from 'renovate/dist/workers/repository/updates/branchify.js';

const day = 86_400_000;
const ago = days => new Date(Date.now() - days * day).toISOString();

// Package name -> version -> age in days. A null age has no publish time.
const registry = {
  stable: { '1.2.0': 90, '1.2.1': 30, '1.9.0': 10, '1.9.1': 1, '2.0.0': 20 },
  ranged: { '1.2.0': 90, '1.4.0': 10 },
  zero: { '0.5.1': 90, '0.5.3': 10, '0.6.0': 10 },
  tiny: { '0.0.3': 90, '0.0.4': 10 },
  fresh: { '1.0.0': 90, '1.0.1': 1 },
  undated: { '1.0.0': 90, '1.0.1': null },
  pinned: { '1.0.0': 90, '1.0.1': 10 },
  pnpm: { '10.0.0': 90, '10.1.0': 10 },
  bun: { '1.3.0': 90, '1.3.1': 10 },
  noisy: { '1.0.0': 90, '1.1.0': 10 },
};
let checks;
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  let body = { check_runs: checks?.runs ?? [] };
  if (pathname.endsWith('/status')) body = { state: checks.state, statuses: checks.statuses ?? [] };
  const versions = registry[pathname.slice(1)];
  if (versions) {
    body = {
      name: pathname.slice(1),
      'dist-tags': { latest: Object.keys(versions).at(-1) },
      versions: Object.fromEntries(Object.keys(versions).map(version => [version, {}])),
      time: Object.fromEntries(Object.entries(versions).filter(([, age]) => age).map(([v, age]) => [v, ago(age)])),
    };
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
});

const npm = (name, currentValue, lockedVersion, depType = 'dependencies') =>
  ({ depName: name, packageName: name, datasource: 'npm', depType, currentValue, ...(lockedVersion && { lockedVersion }) });

async function lookup(config, packageFiles) {
  const files = structuredClone(packageFiles);
  await fetchUpdates({ ...config, baseBranch: 'main' }, files);
  const { branches } = await branchifyUpgrades({ ...config, errors: [], warnings: [] }, files);
  return Object.fromEntries(branches.map(branch => [branch.branchName.replace('renovate/', ''), branch]));
}
const names = branch => branch.upgrades.map(u => `${u.depName}@${u.newVersion}`).sort();

async function checkGroups(adopt, registryUrls) {
  const files = {
    npm: [{ packageFile: 'package.json', lockFiles: ['pnpm-lock.yaml'], deps: [
      npm('stable', '^1.2.0', '1.2.0'), npm('zero', '^0.5.1', '0.5.1'), npm('tiny', '0.0.3', '0.0.3'),
      npm('fresh', '1.0.0', '1.0.0'), npm('undated', '1.0.0', '1.0.0'),
      npm('pinned', '1.0.0', undefined, 'pnpm.overrides'), npm('pnpm', '10.0.0', undefined, 'packageManager'),
      npm('noisy', '1.0.0', '1.0.0'),
    ] }],
    // Renovate's Bun manager extracts no locked versions, so ranges must be bumped.
    bun: [{ packageFile: 'app/package.json', lockFiles: ['app/bun.lock'], deps: [
      npm('ranged', '^1.2.0'), npm('bun', '1.3.0', undefined, 'devDependencies'),
    ] }],
  };
  const branches = await lookup({ ...(await adopt('automerge')), registryUrls }, files);
  const routine = branches['routine-dependencies'];
  assert.deepEqual(names(routine), ['noisy@1.1.0', 'ranged@1.4.0', 'stable@1.9.0', 'zero@0.5.3']);
  assert.equal(routine.upgrades.find(u => u.depName === 'ranged').newValue, '^1.4.0');
  assert.equal(routine.automerge, true);
  assert.equal(routine.prTitle, 'Update routine dependencies');
  assert.equal(calcLimit(routine.upgrades, 'prConcurrentLimit'), 0);
  assert.equal(calcLimit(routine.upgrades, 'branchConcurrentLimit'), 0);
  const merging = Object.entries(branches).filter(([, branch]) => branch.automerge).map(([name]) => name);
  assert.deepEqual(merging.sort(), ['npm-fresh-1.x', 'npm-undated-1.x', 'routine-dependencies'].filter(name => branches[name]).sort());
  // Releases that are too new or undated stay pending instead of joining the group.
  for (const branch of Object.values(branches)) {
    for (const upgrade of branch.upgrades) {
      if (['fresh', 'undated'].includes(upgrade.depName)) assert.equal(upgrade.pendingChecks, true);
    }
  }
  assert.deepEqual(names(branches['pre-1.0-dependencies']), ['tiny@0.0.4', 'zero@0.6.0']);
  assert.deepEqual(names(branches['toolchain']), ['bun@1.3.1', 'pnpm@10.1.0']);
  assert.equal(branches['dependency-overrides'].dependencyDashboardApproval, true);
  const major = Object.values(branches).find(branch => names(branch).includes('stable@2.0.0'));
  assert.equal(major.dependencyDashboardApproval, true);
  assert.equal(major.automerge, false);

  // One local rule splits a bad package out, and another holds it.
  const split = { matchPackageNames: ['noisy'], groupName: null };
  for (const [rule, held] of [[split, false], [{ ...split, dependencyDashboardApproval: true }, true]]) {
    const local = await lookup({ ...(await adopt('automerge', { packageRules: [rule] })), registryUrls }, files);
    assert.deepEqual(names(local['routine-dependencies']), ['ranged@1.4.0', 'stable@1.9.0', 'zero@0.5.3']);
    const own = Object.values(local).find(branch => names(branch).includes('noisy@1.1.0'));
    assert.deepEqual(names(own), ['noisy@1.1.0']);
    assert.equal(own.dependencyDashboardApproval, held);
  }
}

async function checkReviewed(adopt) {
  const update = (depName, datasource, updateType, extra) => ({
    depName, packageName: depName, datasource, currentValue: '1.0.0', currentVersion: '1.0.0',
    versioning: 'semver', updates: [{ updateType, newVersion: '1.0.1', newValue: '1.0.1', newMajor: 1 }], ...extra,
  });
  const config = await adopt('automerge', { lockFileMaintenance: { enabled: true } });
  const { branches } = await branchifyUpgrades({ ...config, errors: [], warnings: [] }, {
    'github-actions': [{ packageFile: '.github/workflows/ci.yml', deps: [
      update('actions/checkout', 'github-tags', 'patch'), update('actions/cache', 'github-tags', 'pinDigest'),
      update('actions/setup-node', 'github-tags', 'digest'),
    ] }],
    dockerfile: [{ packageFile: 'Dockerfile', deps: [update('debian', 'docker', 'digest'), update('node', 'docker', 'minor')] }],
    nvm: [{ packageFile: '.nvmrc', deps: [update('node', 'node-version', 'minor')] }],
    'rust-toolchain': [{ packageFile: 'rust-toolchain.toml', deps: [update('rust', 'rust-version', 'minor')] }],
    cargo: [{ packageFile: 'Cargo.toml', lockFiles: ['Cargo.lock'], deps: [update('serde', 'crate', 'patch')] }],
    pep621: [{ packageFile: 'pyproject.toml', lockFiles: ['uv.lock'], deps: [update('httpx', 'pypi', 'minor')] }],
  });
  const found = Object.fromEntries(branches.map(b => [b.branchName.replace('renovate/', ''), b]));
  assert.equal(found['github-actions'].upgrades.length, 3);
  assert.equal(found['container-images'].upgrades.length, 1);
  assert.equal(found['toolchain'].upgrades.length, 3);
  assert.equal(found['routine-dependencies'].upgrades.length, 2);
  assert.deepEqual(branches.filter(b => b.automerge).map(b => b.branchName), ['renovate/routine-dependencies']);
  assert(branches.some(b => b.isLockFileMaintenance));
}

async function checkSecurity(adopt, registryUrls) {
  const alert = (name, identifier) => ({
    security_advisory: { summary: 'Example', description: 'Example', identifiers: [], severity: 'high' },
    security_vulnerability: { package: { ecosystem: 'npm', name }, first_patched_version: { identifier }, severity: 'high' },
  });
  for (const [name, current, fixed, merges, status] of [
    ['stable', '1.2.0', '1.2.1', true, 'green'],
    ['stable', '1.2.0', '2.0.0', false, 'green'],
    ['zero', '0.5.1', '0.5.3', true, 'green'],
    ['zero', '0.5.1', '0.6.0', false, 'green'],
    ['fresh', '1.0.0', '1.0.1', true, 'yellow'],
    ['undated', '1.0.0', '1.0.1', true, 'yellow'],
  ]) {
    platforms.set('github', { getVulnerabilityAlerts: async () => [alert(name, fixed)] });
    setPlatformApi('github');
    const config = await detectVulnerabilityAlerts({ ...(await adopt('automerge')), registryUrls });
    const branches = Object.values(await lookup(config, {
      npm: [{ packageFile: 'package.json', lockFiles: ['pnpm-lock.yaml'], deps: [npm(name, current, current)] }],
    }));
    const label = `${name} ${fixed}`;
    assert.equal(branches.length, 1, label);
    const [fix] = branches;
    assert.deepEqual(names(fix), [`${name}@${fixed}`], label);
    assert(fix.isVulnerabilityAlert && !fix.pendingChecks, label);
    assert.deepEqual(fix.schedule, [], label);
    assert.equal(fix.prCreation, 'immediate', label);
    assert.equal(fix.dependencyDashboardApproval, false, label);
    assert.equal(calcLimit(fix.upgrades, 'prConcurrentLimit'), 0, label);
    assert.equal(fix.automerge, merges, label);
    // The PR opens at once, but a pending status holds the merge until the fix is old enough.
    assert.equal((await computeInternalChecksStatus(fix)).stabilityStatus, status, label);
  }
}

async function checkMergeGate(adopt) {
  const run = (conclusion, status = 'completed') => ({ name: 'ci', status, conclusion });
  const config = await adopt('automerge');
  let merged = 0;
  platforms.set('github', { getBranchStatus, isBranchMergeQueueEnabled: async () => false, mergePr: async () => { merged += 1; return true; } });
  platformScmImpls.set('github', class {
    isBranchConflicted = async () => false;
    isBranchModified = async () => false;
    deleteBranch = async () => {};
  });
  setPlatformApi('github');
  const cases = [
    ['no checks', { state: 'pending' }, false],
    ['only Renovate statuses', { state: 'success', statuses: [{ context: 'renovate/stability-days', state: 'success' }] }, false],
    ['queued', { state: 'pending', runs: [run(null, 'queued')] }, false],
    ['one still running', { state: 'pending', runs: [run('success'), run(null, 'in_progress')] }, false],
    ['cancelled', { state: 'pending', runs: [run('cancelled')] }, false],
    ['one failed', { state: 'pending', runs: [run('success'), run('failure')] }, false],
    ['release age pending', { state: 'pending', statuses: [{ context: 'renovate/stability-days', state: 'pending' }], runs: [run('success')] }, false],
    ['passed', { state: 'pending', runs: [run('success')] }, true],
    // Known gap: Renovate counts a skipped check as a pass, so only a required CI check stops this one.
    ['skipped only', { state: 'pending', runs: [run('skipped')] }, true],
  ];
  for (const [index, [label, value, merges]] of cases.entries()) {
    checks = value;
    merged = 0;
    const result = await checkAutoMerge({ number: index + 1, title: label }, { ...config, automerge: true, baseBranch: 'main', branchName: `renovate/case-${index}` });
    assert.equal(result.automerged, merges, label);
    assert.equal(merged, merges ? 1 : 0, label);
  }
}

export async function validateAutomerge(adopt) {
  const config = await adopt('automerge');
  const routine = await adopt('routine');
  for (const key of ['timezone', 'minimumReleaseAge', 'internalChecksFilter', 'ignoreScripts', 'ignorePlugins', 'ignorePaths', 'automerge', 'dependencyDashboard']) {
    assert.deepEqual(config[key], routine[key], key);
  }
  assert.equal(config.platformAutomerge, false);
  assert.equal(config.ignoreTests, false);
  // False would make Renovate skip merging whenever it runs outside the schedule.
  assert.equal(config.updateNotScheduled, true);
  assert.equal(config.osvVulnerabilityAlerts, true);
  assert.equal(config.lockFileMaintenance.enabled, false);
  assert.equal(config.vulnerabilityAlerts.automerge, undefined);
  for (const [utc, allowed] of [['2026-01-06T07:59Z', false], ['2026-01-06T08:00Z', true], ['2026-01-07T07:59Z', true], ['2026-01-07T08:00Z', false]]) {
    const { mock } = await import('node:test');
    mock.timers.enable({ apis: ['Date'], now: Date.parse(utc) });
    assert.equal(isScheduledNow(config), allowed, utc);
    mock.timers.reset();
  }

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    setBaseUrl(url);
    await checkGroups(adopt, [url]);
    await checkReviewed(adopt);
    await checkSecurity(adopt, [url]);
    await checkMergeGate(adopt);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
