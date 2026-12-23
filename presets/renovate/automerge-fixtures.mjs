// A local stand-in for the npm, PyPI and GitHub APIs, plus helpers that run Renovate's own code against it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GlobalConfig } from 'renovate/dist/config/global.js';
import platforms from 'renovate/dist/modules/platform/api.js';
import { getBranchStatus, getBranchStatusCheck, setBranchStatus } from 'renovate/dist/modules/platform/github/index.js';
import { setPlatformApi } from 'renovate/dist/modules/platform/index.js';
import { platformScmImpls } from 'renovate/dist/modules/platform/scm.js';
import { setBaseUrl } from 'renovate/dist/util/http/github.js';
import { extractAllDependencies } from 'renovate/dist/workers/repository/extract/index.js';
import { detectVulnerabilityAlerts } from 'renovate/dist/workers/repository/init/vulnerability.js';
import { fetchUpdates } from 'renovate/dist/workers/repository/process/fetch.js';
import { Vulnerabilities } from 'renovate/dist/workers/repository/process/vulnerabilities.js';
import { branchifyUpgrades } from 'renovate/dist/workers/repository/updates/branchify.js';

const day = 86_400_000;
export const ago = days => new Date(Date.now() - days * day).toISOString();

// Package name -> version -> age in days. A null age has no publish time.
const registry = {
  stable: { '1.2.0': 90, '1.2.1': 30, '1.9.0': 10, '1.9.1': 1, '2.0.0': 20 },
  noisy: { '1.0.0': 90, '1.1.0': 10 },
  zero: { '0.5.1': 90, '0.5.3': 10, '0.6.0': 10 },
  tiny: { '0.0.3': 90, '0.0.4': 10 },
  // The limit is three days plus Renovate's 30 minute buffer.
  inside: { '1.0.0': 90, '1.0.1': 3 },
  outside: { '1.0.0': 90, '1.0.1': 3.05 },
  undated: { '1.0.0': 90, '1.0.1': null },
  beta: { '1.0.0-beta.1': 90, '1.1.0': 10 },
  epoch: { '1!0.5.1': 90, '1!0.6.0': 10 },
  epochpatch: { '1!0.0.1': 90, '1!0.0.2': 10 },
  candidate: { '1.0.0rc1': 90, '1.0.0': 10 },
  newepoch: { '1.0.0': 90, '1!1.0.1': 10 },
  plain: { '1.1.0': 90, '1.1.1': 10 },
};
export const github = { runs: [], statuses: [], posted: [] };

// This repository's main branch, oldest commit first, with the files each commit changed.
export const commits = [
  { sha: '1'.repeat(40), files: ['presets/renovate/v1/automerge.json'] },
  { sha: '2'.repeat(40), files: ['presets/renovate/v1/locks.json', 'presets/renovate/README.md'] },
  { sha: '3'.repeat(40), files: ['presets/renovate/README.md', 'presets/renovate/v10/automerge.json', 'docs/presets/renovate/v1/automerge.json'] },
];
// A pin so far behind that GitHub's list of changed files stops at 300, before any preset.
export const distant = '4'.repeat(40);
function compare(base) {
  const pinned = commits.findIndex(commit => commit.sha === base);
  const newer = base === distant ? [{ sha: commits.at(-1).sha, files: Array.from({ length: 300 }, (_, i) => `docs/${i}.md`) }] : commits.slice(pinned + 1);
  return pinned < 0 && base !== distant ? undefined : {
    base_commit: { sha: base },
    commits: newer.map(({ sha }) => ({ sha })),
    files: newer.flatMap(({ files }) => files).map(filename => ({ filename })),
  };
}

const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  const [name, kind] = path.slice(1).split('/');
  const versions = registry[name];
  let body = { check_runs: github.runs };
  if (req.method === 'POST' && path.includes('/statuses/')) {
    const chunks = await Array.fromAsync(req);
    body = JSON.parse(Buffer.concat(chunks));
    github.posted.push(body);
    github.statuses = [...github.statuses.filter(status => status.context !== body.context), body];
  } else if (path.endsWith('/statuses')) {
    body = github.statuses;
  } else if (path.endsWith('/status')) {
    const states = github.statuses.map(status => status.state);
    body = { state: ['failure', 'pending'].find(state => states.includes(state)) ?? (states.length ? 'success' : 'pending'), statuses: github.statuses };
  } else if (versions && kind === 'json') {
    body = { info: { name }, releases: Object.fromEntries(Object.entries(versions).map(([version, age]) => [version, [{ upload_time: ago(age) }]])) };
  } else if (versions) {
    body = {
      name,
      'dist-tags': { latest: Object.keys(versions).at(-1) },
      versions: Object.fromEntries(Object.keys(versions).map(version => [version, {}])),
      time: Object.fromEntries(Object.entries(versions).filter(([, age]) => age).map(([version, age]) => [version, ago(age)])),
    };
  } else if (path.startsWith('/repos/zaks-io/.github/compare/')) {
    body = compare(path.match(/\/compare\/(.+)\.\.\.main$/)?.[1]);
    if (!body) res.statusCode = 404;
  } else if (!path.startsWith('/repos/')) {
    res.statusCode = 404;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body ?? {}));
});

let registryUrls;
export async function withServer(run) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  registryUrls = [`http://127.0.0.1:${server.address().port}/`];
  setBaseUrl(registryUrls[0]);
  try {
    await run();
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

export const merges = [];
function useGithub(files = [], alerts = []) {
  platforms.set('github', {
    getBranchStatus, getBranchStatusCheck, setBranchStatus,
    getVulnerabilityAlerts: async () => alerts,
    isBranchMergeQueueEnabled: async () => false,
    mergePr: async pr => { merges.push(pr); return true; },
  });
  platformScmImpls.set('github', class {
    getFileList = async () => files;
    isBranchConflicted = async () => false;
    isBranchModified = async () => false;
    deleteBranch = async () => {};
  });
  setPlatformApi('github');
}
useGithub();

/** Runs Renovate's extractors for every manager on a small repository. */
export async function extract(config, files) {
  const localDir = mkdtempSync(join(tmpdir(), 'renovate-preset-'));
  try {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(localDir, file)), { recursive: true });
      writeFileSync(join(localDir, file), typeof content === 'string' ? content : JSON.stringify(content));
    }
    GlobalConfig.set({ localDir, cacheDir: join(localDir, '.cache') });
    useGithub(Object.keys(files));
    return (await extractAllDependencies(config)).packageFiles;
  } finally {
    rmSync(localDir, { recursive: true });
  }
}

export async function branchify(config, packageFiles) {
  const { branches } = await branchifyUpgrades({ ...config, errors: [], warnings: [] }, packageFiles);
  return Object.fromEntries(branches.map(branch => [branch.branchName.replace('renovate/', ''), branch]));
}

/** Extracts a repository, looks its packages up in the local registry and returns the branches. */
export async function propose(config, files, { alerts = [], osv = {} } = {}) {
  useGithub([], alerts.map(({ ecosystem = 'npm', name, fixed }) => ({
    security_advisory: { summary: 'Example', description: 'Example', identifiers: [], severity: 'high' },
    security_vulnerability: { package: { ecosystem, name }, first_patched_version: { identifier: fixed }, severity: 'high' },
  })));
  // Renovate appends alert rules to the config it is given, so work on a copy.
  const local = await detectVulnerabilityAlerts({ ...structuredClone(config), baseBranch: 'main', registryUrls });
  for (const manager of local.customManagers) manager.registryUrlTemplate = manager.registryUrlTemplate.replace('https://api.github.com/', registryUrls[0]);
  const packageFiles = await extract(local, files);
  if (Object.keys(osv).length) {
    const offline = { getVulnerabilities: async (_, name) => (osv[name] ? [osvEntry(name, osv[name])] : []) };
    await new Vulnerabilities(offline).appendVulnerabilityPackageRules(local, packageFiles);
  }
  await fetchUpdates(local, packageFiles);
  return branchify(local, packageFiles);
}

const osvEntry = (name, { ecosystem = 'npm', fixed }) => ({
  id: 'GHSA-xxxx-xxxx-xxxx', modified: ago(5), published: ago(5), summary: 'Example', details: 'Example',
  affected: [{ package: { ecosystem, name }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed }] }] }],
});

/** A pnpm repository whose lockfile holds `versions`. */
export function pnpmRepo(dependencies, versions, extra = {}) {
  const lock = Object.entries(dependencies)
    .map(([name, specifier]) => `      ${name}:\n        specifier: ${specifier}\n        version: ${versions[name] ?? specifier}\n`);
  return {
    'package.json': { name: 'app', dependencies, ...extra },
    'pnpm-lock.yaml': `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n${lock.join('')}`,
  };
}
export const bunRepo = dependencies => ({ 'package.json': { name: 'app', dependencies }, 'bun.lock': '{}' });

export const names = branch => branch?.upgrades.map(upgrade => `${upgrade.depName}@${upgrade.newVersion}`).sort();
/** Every package update allowed to merge itself. One update that is not allowed holds its whole branch, so check them one by one. Lockfile refreshes name no package and are tested on their own. */
export const merging = branches => [...new Set(Object.values(branches).flatMap(branch => branch.upgrades).filter(upgrade => upgrade.automerge && !upgrade.isLockFileMaintenance).map(upgrade => upgrade.depName))].sort();
