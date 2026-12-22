import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock } from 'node:test';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import schema from 'renovate/renovate-schema.json' with { type: 'json' };
import { getConfig } from 'renovate/dist/config/defaults.js';
import { mergeChildConfig } from 'renovate/dist/config/index.js';
import { presetSources, resolveConfigPresets } from 'renovate/dist/config/presets/index.js';
import { fetchPreset } from 'renovate/dist/config/presets/util.js';
import { init } from 'renovate/dist/logger/index.js';
import platforms from 'renovate/dist/modules/platform/api.js';
import { setPlatformApi } from 'renovate/dist/modules/platform/index.js';
import { checkMinimumReleaseAge } from 'renovate/dist/util/minimum-release-age.js';
import { calcLimit } from 'renovate/dist/workers/global/limits.js';
import { getFilteredFileList } from 'renovate/dist/workers/repository/extract/file-match.js';
import { detectVulnerabilityAlerts } from 'renovate/dist/workers/repository/init/vulnerability.js';
import { isScheduledNow } from 'renovate/dist/workers/repository/update/branch/schedule.js';
import { branchifyUpgrades } from 'renovate/dist/workers/repository/updates/branchify.js';
import { flattenUpdates } from 'renovate/dist/workers/repository/updates/flatten.js';
import { validateAutomerge } from './validate-automerge.mjs';

await init();
assert.equal(schema['x-renovate-version'], '45.49.0');
const validate = addFormats(new Ajv({ strict: false, inlineRefs: false })).compile(schema);
const files = new Map();
for (const name of ['routine', 'locks', 'automerge']) {
  const file = `v1/${name}.json`;
  const config = JSON.parse(readFileSync(new URL(file, import.meta.url)));
  assert(validate(config), JSON.stringify(validate.errors));
  files.set(`presets/renovate/${file}`, config);
}

// Exercise Renovate's parser, relative refs and merge order with local GitHub responses.
const sha = 'a'.repeat(40);
presetSources.github.load = () => ({
  getPreset: ({ repo, presetName, presetPath, tag }) => fetchPreset({
    repo, filePreset: presetName, presetPath, tag, endpoint: 'https://api.github.com/',
    fetch(owner, path, _, ref) {
      assert.equal(owner, 'zaks-io/.github');
      assert.equal(ref, sha);
      assert(files.has(path), path);
      return structuredClone(files.get(path));
    },
  }),
});

async function adopt(name, overrides = {}) {
  const { config } = await resolveConfigPresets({
    extends: [`github>zaks-io/.github//presets/renovate/v1/${name}#${sha}`],
    ...overrides,
  });
  return mergeChildConfig(getConfig(), { ...config, semanticCommits: 'disabled' });
}

const routine = await adopt('routine');
const locks = await adopt('locks');
const manifests = ['app', 'vendor', 'examples', 'test', 'tests', '__tests__', '__fixtures__']
  .map(dir => `${dir}/package.json`);
for (const config of [routine, locks]) {
  assert.deepEqual(getFilteredFileList(config, manifests), ['app/package.json']);
  assert.equal(config.dependencyDashboard.enabled, true);
  assert.equal(config.prConcurrentLimit, 2);
  assert.equal(config.prHourlyLimit, 2);
  assert.equal(config.updateNotScheduled, false);
  assert.equal(config.ignoreScripts, true);
  assert.equal(config.ignorePlugins, true);
  assert.equal(config.automerge, false);
  assert.equal(config.internalChecksFilter, 'strict');
}

function dep(name, updateType, datasource = 'npm', depType = 'dependencies', currentValue = '1.0.0') {
  return {
    depName: name, packageName: name, datasource, depType,
    currentVersion: currentValue, currentValue,
    versioning: datasource === 'github-tags' ? 'github-actions' : datasource,
    updates: [updateType === 'pinDigest'
      ? { updateType, newValue: currentValue }
      : { updateType, newMajor: updateType === 'major' ? 2 : 1 }],
  };
}

const fixtures = {
  npm: [{ packageFile: 'package.json', lockFiles: ['package-lock.json'], deps: [
    dep('eslint', 'minor'), dep('@eslint/js', 'patch'), dep('other', 'patch'), dep('eslint', 'major'),
  ] }],
  'github-actions': [{ packageFile: '.github/workflows/check.yml', deps: [
    dep('actions/checkout', 'pinDigest', 'github-tags', 'action', 'v3'),
    dep('actions/checkout', 'pinDigest', 'github-tags', 'action', 'v4'),
  ] }],
  dockerfile: [{ packageFile: 'Dockerfile', deps: [
    dep('node', 'pinDigest', 'docker', 'stage', '20-alpine'),
    dep('node', 'pinDigest', 'docker', 'stage', '22-alpine'),
  ] }],
  bun: [{ packageFile: 'app/package.json', lockFiles: ['app/bun.lock'], deps: [] }],
};

const updates = await flattenUpdates(routine, structuredClone(fixtures));
assert.equal(updates.length, 8);
const [eslint, js, other, major, ...pins] = updates;
assert.equal(eslint.groupName, 'ESLint core');
assert.equal(eslint.branchName, js.branchName);
assert.equal(other.groupName, null);
assert.equal(eslint.dependencyDashboardApproval, false);
assert.equal(major.dependencyDashboardApproval, true);
assert.notEqual(major.branchName, eslint.branchName);
assert(pins.every(pin => pin.pinDigests && pin.branchName.endsWith(`-${pin.currentValue}`)));
assert(!other.pinDigests);
assert(updates.every(update => !update.automerge && !update.isLockFileMaintenance));

const combined = structuredClone(fixtures);
combined.npm[0].deps = [{
  ...dep('sample', 'pin'), currentValue: '^1.0.0',
  updates: [
    { updateType: 'pin', newMajor: 1, newValue: '1.0.0' },
    { updateType: 'minor', newMajor: 1, newValue: '1.1.0' },
  ],
}];
const { branches } = await branchifyUpgrades({ ...locks, errors: [], warnings: [] }, combined);
assert.equal(branches.length, 8);
assert(branches.every(branch => branch.upgrades.length === 1));
const maintenance = branches.filter(u => u.isLockFileMaintenance);
assert.deepEqual(maintenance.map(u => u.manager).sort(), ['bun', 'npm']);
assert.notEqual(maintenance[0].branchName, maintenance[1].branchName);
assert(maintenance.every(u => u.prTitle.includes(`(${u.manager})`)));
assert(maintenance.every(u => !u.automerge));

mock.timers.enable({ apis: ['Date'] });
for (const [utc, allowed] of [
  ['2026-01-06T08:59Z', false], ['2026-01-06T09:00Z', true],
  ['2026-01-07T09:00Z', false],
  ['2026-07-07T08:00Z', true], ['2026-07-07T12:00Z', false],
]) {
  mock.timers.setTime(Date.parse(utc));
  for (const update of [eslint, ...maintenance]) assert.equal(isScheduledNow(update), allowed, utc);
}
function pending(update, days) {
  return checkMinimumReleaseAge(update, new Date(Date.now() - days * 86400000)).isPending;
}

assert.equal(eslint.minimumReleaseAge, '3 days');
assert(pending(eslint, 2) && !pending(eslint, 4));
assert(!checkMinimumReleaseAge(eslint).isPending);

const local = await adopt('routine', {
  schedule: ['* 5-8 * * 2'],
  branchConcurrentLimit: 2,
  ignorePaths: routine.ignorePaths.filter(path => path !== '**/examples/**'),
  minimumReleaseAge: '7 days',
  packageRules: [{ matchPackageNames: ['other'], enabled: false }],
});
const localUpdates = await flattenUpdates(local, structuredClone(fixtures));
assert.deepEqual(getFilteredFileList(local, manifests), ['app/package.json', 'examples/package.json']);
assert.equal(calcLimit(localUpdates, 'branchConcurrentLimit'), 2);
assert(isScheduledNow(localUpdates[0]) && pending(localUpdates[0], 4));
assert(!localUpdates.some(u => u.depName === 'other'));

mock.timers.setTime(Date.parse('2026-07-08T12:00Z'));
assert(!isScheduledNow(local));
for (const [updateType, identifier] of [['minor', '1.1.0'], ['major', '2.0.0']]) {
  platforms.set('github', {
    getVulnerabilityAlerts: async () => [{
      security_advisory: { summary: 'Example', description: 'Example', identifiers: [], severity: 'high' },
      security_vulnerability: {
        package: { ecosystem: 'npm', name: 'eslint' },
        first_patched_version: { identifier },
        severity: 'high',
      },
    }],
  });
  setPlatformApi('github');
  const secured = await detectVulnerabilityAlerts(local);
  const [fix] = await flattenUpdates(secured, {
    npm: [{ packageFile: 'package.json', deps: [dep('eslint', updateType)] }],
  });
  assert(fix.isVulnerabilityAlert);
  assert.equal(fix.vulnerabilityFixVersion, identifier);
  assert(isScheduledNow(fix) && !pending(fix, 0));
  assert.equal(fix.groupName, null);
  assert.equal(fix.prConcurrentLimit, 0);
  assert.equal(calcLimit([fix], 'branchConcurrentLimit'), 0);
  assert.equal(fix.prCreation, 'immediate');
  assert.equal(fix.dependencyDashboardApproval, false);
  assert.equal(fix.automerge, false);
}
mock.timers.reset();
await validateAutomerge(adopt);
console.log('Renovate schema and policy checks passed');
