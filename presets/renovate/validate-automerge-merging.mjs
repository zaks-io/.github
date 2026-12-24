import assert from 'node:assert/strict';
import { computeInternalChecksStatus, setStability } from 'renovate/dist/workers/repository/update/branch/status-checks.js';
import { checkAutoMerge } from 'renovate/dist/workers/repository/update/pr/automerge.js';
import { calcLimit } from 'renovate/dist/workers/global/limits.js';
import { bunRepo, github, merges, merging, names, pnpmRepo, propose } from './automerge-fixtures.mjs';

let number = 0;
export async function tryMerge(branch, runs, statuses = []) {
  // Renovate's caller checks this flag first, so a branch without it never gets here.
  assert.equal(branch.automerge, true);
  Object.assign(github, { runs, statuses });
  merges.length = 0;
  number += 1;
  const result = await checkAutoMerge({ number, title: 'Example' }, branch);
  assert.equal(merges.length, result.automerged ? 1 : 0);
  return result.automerged;
}
export const run = (conclusion, status = 'completed') => ({ name: 'ci', status, conclusion });

async function checkSecurity(config) {
  for (const [name, current, fixed, merges, status] of [
    ['stable', '1.2.0', '1.2.1', true, 'green'],
    ['stable', '1.2.0', '2.0.0', false, 'green'],
    ['zero', '0.5.1', '0.5.3', true, 'green'],
    ['zero', '0.5.1', '0.6.0', false, 'green'],
    ['outside', '1.0.0', '1.0.1', true, 'green'],
    ['inside', '1.0.0', '1.0.1', true, 'yellow'],
    ['undated', '1.0.0', '1.0.1', true, 'yellow'],
  ]) {
    // The same rules must hold for GitHub alerts and for OSV, and for pnpm and Bun.
    for (const repo of [pnpmRepo({ [name]: current }, {}), bunRepo({ [name]: current })]) {
      for (const source of [{ alerts: [{ name, fixed }] }, { osv: { [name]: { fixed } } }]) {
        const label = `${name} ${fixed} ${Object.keys(source)} ${Object.keys(repo)}`;
        const fix = (await propose(config, repo, source))[`npm-${name}-vulnerability`];
        assert.deepEqual(names(fix), [`${name}@${fixed}`], label);
        assert(fix.isVulnerabilityAlert && !fix.pendingChecks, label);
        assert.deepEqual(fix.schedule, [], label);
        assert.equal(fix.prCreation, 'immediate', label);
        assert.equal(fix.dependencyDashboardApproval, false, label);
        assert.equal(calcLimit(fix.upgrades, 'prConcurrentLimit'), 0, label);
        assert.equal(fix.automerge, merges, label);
        assert.equal((await computeInternalChecksStatus(fix)).stabilityStatus, status, label);
      }
    }
  }
  // When the fix is outside a Bun range, the PR must carry the fix and wait for a person.
  for (const [name, range, fixed] of [['stable', '^1.2.0', '2.0.0'], ['zero', '^0.5.1', '0.6.0']]) {
    const branches = await propose(config, bunRepo({ [name]: range }), { alerts: [{ name, fixed }] });
    assert.deepEqual(names(branches[`npm-${name}-vulnerability`]), [`${name}@${fixed}`]);
    assert.deepEqual(merging(branches), []);
  }
  // uv.lock is the one lockfile where OSV also covers packages the project does not declare.
  const uv = await propose(config, {
    'pyproject.toml': '[project]\nname = "app"\nversion = "1"\ndependencies = []\n',
    'uv.lock': 'version = 1\n[[package]]\nname = "plain"\nversion = "1.1.0"\nsource = { registry = "https://pypi.org/simple" }\n',
  }, { osv: { plain: { ecosystem: 'PyPI', fixed: '1.1.1' } } });
  assert.deepEqual(names(uv['pypi-plain-vulnerability']), ['plain@1.1.1']);
  assert.deepEqual(merging(uv), []);
}

/** Follows one security PR through Renovate's status, GitHub's API and the merge decision. */
async function checkReleaseAgeHold(config) {
  for (const [name, state, merged] of [['inside', 'pending', false], ['undated', 'pending', false], ['outside', 'success', true]]) {
    const branches = await propose(config, pnpmRepo({ [name]: '1.0.0' }, {}), { alerts: [{ name, fixed: '1.0.1' }] });
    const fix = branches[`npm-${name}-vulnerability`];
    Object.assign(github, { runs: [run('success')], statuses: [], posted: [] });
    await setStability({ ...fix, ...(await computeInternalChecksStatus(fix)) });
    assert.deepEqual(github.posted.map(status => [status.context, status.state]), [['renovate/stability-days', state]], name);
    assert.equal(await tryMerge(fix, [run('success')], github.statuses), merged, name);
  }
}

async function checkMergeGate(config) {
  const branches = await propose(config, pnpmRepo({ stable: '1.2.0' }, {}));
  const status = (context, state) => ({ context, state });
  for (const [label, runs, statuses, expected] of [
    ['no checks', [], [], false],
    ['only Renovate statuses', [], [status('renovate/stability-days', 'success')], false],
    ['queued', [run(null, 'queued')], [], false],
    ['one still running', [run('success'), run(null, 'in_progress')], [], false],
    ['cancelled', [run('cancelled')], [], false],
    ['one failed', [run('success'), run('failure')], [], false],
    ['release age pending', [run('success')], [status('renovate/stability-days', 'pending')], false],
    ['passed', [run('success')], [], true],
    // Known gap: Renovate counts a skipped check as a pass, so only a required CI check stops this one.
    ['skipped only', [run('skipped')], [], true],
  ]) {
    assert.equal(await tryMerge(branches['routine-dependencies'], runs, statuses), expected, label);
  }
}

export async function validateMerging(adopt) {
  const config = await adopt('automerge');
  await checkSecurity(config);
  await checkReleaseAgeHold(config);
  await checkMergeGate(config);
}
