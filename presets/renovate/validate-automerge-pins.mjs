// Checks the PRs that move a repository's pin of these presets.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { calcLimit } from 'renovate/dist/workers/global/limits.js';
import { doAutoReplace } from 'renovate/dist/workers/repository/update/branch/auto-replace.js';
import { isScheduledNow } from 'renovate/dist/workers/repository/update/branch/schedule.js';
import { getPlatformPrOptions } from 'renovate/dist/workers/repository/update/pr/index.js';
import { getPrNotes } from 'renovate/dist/workers/repository/update/pr/body/notes.js';
import { branchify, commits, distant, extract, pnpmRepo, propose } from './automerge-fixtures.mjs';
import { run, tryMerge } from './validate-automerge-merging.mjs';

const datasource = 'custom.renovate-preset';
const [first, second, head] = commits.map(commit => commit.sha);
const pin = (ref, name = 'automerge') => `github>zaks-io/.github//presets/renovate/v1/${name}#${ref}`;
const consumer = (...refs) => ({ 'renovate.json': `${JSON.stringify({ extends: refs }, null, 2)}\n` });
const isPin = upgrade => upgrade.datasource === datasource;
const pinBranches = branches => Object.values(branches).filter(branch => branch.upgrades.some(isPin));

async function checkLocations(config) {
  const text = `{ "extends": ["${pin(first)}"] }`;
  const found = ['renovate.json', '.github/renovate.json', 'renovate.json5', '.github/renovate.json5'];
  const ignored = ['README.md', 'docs/renovate.json', 'app/renovate.json', 'app/.github/renovate.json', 'presets/renovate/README.md', 'presets/renovate/v1/automerge.json', 'renovate.json.md', 'my-renovate.json', '.github/workflows/renovate.json'];
  const { regex } = await extract(config, Object.fromEntries([...found, ...ignored].map(file => [file, text])));
  assert.deepEqual(regex.map(file => file.packageFile).sort(), found.sort());
  // Only a full commit SHA of these presets is a pin.
  const others = [pin('main'), pin('v1.0.0'), pin('abc1234'), pin(first).replace('#', '?'), pin(first).replace('zaks-io', 'someone'), pin(first).replace('/v1/', '/v2/'), `github>zaks-io/.github#${first}`];
  assert.equal((await extract(config, consumer(...others))).regex, undefined);
}

async function checkWhenOpened(config) {
  for (const [label, ref, expected] of [
    ['two preset commits behind', first, [head]],
    ['only other files changed since', second, []],
    ['at main', head, []],
    ['too many changed files for GitHub to list', distant, [head]],
    ['not a commit on GitHub', 'f'.repeat(40), []],
  ]) {
    const branches = pinBranches(await propose(config, consumer(pin(ref))));
    assert.deepEqual(branches.map(branch => branch.upgrades[0].newDigest), expected, label);
  }
}

async function checkPullRequest(adopt) {
  // A pin has no publish time, so a strict release age must not hold the PR forever.
  const config = await adopt('automerge', { minimumReleaseAge: '7 days', minimumReleaseAgeBehaviour: 'timestamp-required' });
  const files = consumer(pin(first), pin(first, 'locks'));
  const [branch, ...rest] = pinBranches(await propose(config, files));
  assert.deepEqual([rest.length, branch.upgrades.length, branch.pendingChecks], [0, 2, undefined]);
  assert.equal(getPrNotes(branch).trim(), `[Compare the pinned commit with the new one](https://github.com/zaks-io/.github/compare/${first}...${head})`);
  assert.equal(calcLimit(branch.upgrades, 'prConcurrentLimit'), 0);
  let content = files['renovate.json'];
  for (const upgrade of branch.upgrades) content = await doAutoReplace(upgrade, content, false);
  assert.equal(content, consumer(pin(head), pin(head, 'locks'))['renovate.json']);
}

// Settings a consuming repository might use to group or merge everything.
const all = { matchPackageNames: ['*'], automerge: true };
const consumers = {
  'no settings': {},
  'every global setting': { automerge: true, automergeType: 'branch', platformAutomerge: true, automergeSchedule: ['at any time'], ignoreTests: true, groupName: 'everything', digest: { automerge: true, automergeSchedule: ['at any time'] } },
  'a rule for everything': { platformAutomerge: true, automergeType: 'branch', packageRules: [{ ...all, groupName: 'everything' }] },
  'a rule for digests': { packageRules: [{ matchUpdateTypes: ['digest'], groupName: 'GitHub Actions', automerge: true }] },
  'a rule for custom managers': { packageRules: [{ matchManagers: ['custom.regex'], groupName: 'routine dependencies', automerge: true }] },
};

async function checkNeverMerges(adopt) {
  const files = { ...consumer(pin(first)), ...pnpmRepo({ stable: '1.2.0' }, {}), '.github/workflows/ci.yml': `jobs:\n  ci:\n    steps:\n      - uses: actions/checkout@${first} # v4.0.0\n` };
  for (const [label, settings] of Object.entries(consumers)) {
    const config = await adopt('automerge', settings);
    const packageFiles = await extract(config, files);
    for (const dep of Object.values(packageFiles).flat().flatMap(file => file.deps)) dep.updates = [{ updateType: 'digest', newValue: dep.currentValue, newDigest: head }];
    const branches = await branchify(config, packageFiles);
    assert(Object.values(branches).some(branch => branch.upgrades.some(upgrade => upgrade.depName === 'actions/checkout')), label);
    const [branch, ...rest] = pinBranches(branches);
    assert.deepEqual([rest.length, branch.upgrades.map(upgrade => upgrade.datasource)], [0, [datasource]], label);
    // Only a rule can turn the flag back on, and the merge schedule still stops that.
    assert.equal(branch.automerge, Boolean(settings.packageRules), label);
    // GitHub auto-merge ignores the merge schedule, and a branch merge outside it would never open a PR.
    assert.deepEqual([branch.platformAutomerge, branch.automergeType], [false, 'pr'], label);
    assert.equal(await tryMerge({ ...branch, automerge: true }, [run('success')]), false, label);
  }
  const { automergeSchedule } = (await adopt('automerge')).packageRules.at(-1);
  for (const day of ['2027-02-28', '2027-03-01', '2027-03-03', '2028-01-31', '2028-02-29', '2028-03-01', '2028-03-02', '2028-03-31']) {
    mock.timers.enable({ apis: ['Date'], now: Date.parse(`${day}T20:00Z`) });
    assert.equal(isScheduledNow({ automergeSchedule, timezone: 'America/Los_Angeles' }, 'automergeSchedule'), false, day);
    mock.timers.reset();
  }
  // Known gaps: a repository's own rules run last, so one that matches the pin can replace any of these settings.
  const withRule = async rule => pinBranches(await propose(await adopt('automerge', { packageRules: [{ ...all, ...rule }] }), consumer(pin(first))))[0];
  assert.equal(await tryMerge(await withRule({ automergeSchedule: ['at any time'] }), [run('success')]), true);
  // GitHub auto-merge does not wait for the merge schedule.
  assert.equal(getPlatformPrOptions(await withRule({})).usePlatformAutomerge, false);
  assert.equal(getPlatformPrOptions(await withRule({ platformAutomerge: true })).usePlatformAutomerge, true);
  assert.equal((await withRule({ automergeType: 'branch' })).automergeType, 'branch');
  // Excluding the pin from the rule closes them.
  const excluded = await withRule({ matchDatasources: [`!${datasource}`], platformAutomerge: true, automergeType: 'branch', automergeSchedule: ['at any time'] });
  assert.deepEqual([excluded.automerge, excluded.platformAutomerge, excluded.automergeType], [false, false, 'pr']);
}

export async function validatePins(adopt) {
  const config = await adopt('automerge');
  await checkLocations(config);
  await checkWhenOpened(config);
  await checkPullRequest(adopt);
  await checkNeverMerges(adopt);
}
