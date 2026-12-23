// Runs Renovate's own lockfile refresh with the real package managers on PATH, against a local registry with known publish times.
// Usage: node check-refresh-age.mjs npm pnpm bun uv
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { getConfig } from 'renovate/dist/config/defaults.js';
import { GlobalConfig } from 'renovate/dist/config/global.js';
import { mergeChildConfig } from 'renovate/dist/config/index.js';
import { resolveConfigPresets } from 'renovate/dist/config/presets/index.js';
import { init } from 'renovate/dist/logger/index.js';
import { getAdditionalFiles } from 'renovate/dist/modules/manager/npm/post-update/index.js';
import platforms from 'renovate/dist/modules/platform/api.js';
import { DefaultGitScm } from 'renovate/dist/modules/platform/default-scm.js';
import { setPlatformApi } from 'renovate/dist/modules/platform/index.js';
import { platformScmImpls } from 'renovate/dist/modules/platform/scm.js';
import { initRepo, syncGit } from 'renovate/dist/util/git/index.js';
import { extractAllDependencies } from 'renovate/dist/workers/repository/extract/index.js';
import { getUpdatedPackageFiles } from 'renovate/dist/workers/repository/update/branch/get-updated.js';
import { branchifyUpgrades } from 'renovate/dist/workers/repository/updates/branchify.js';

// Package name -> version -> [age in days, dependencies]. Two days is younger than the limit but older than pnpm's own one-day default.
const registry = {
  lib: { '1.0.0': [90, { indirect: '^1.0.0' }], '1.1.0': [10, { indirect: '^1.0.0' }], '1.2.0': [2, { indirect: '^1.0.0' }] },
  indirect: { '1.0.0': [90], '1.1.0': [10], '1.2.0': [2] },
  ranged: { '1.0.0': [90], '1.1.0': [10] },
  exact: { '1.0.0': [90], '1.1.0': [10] },
  young: { '1.0.0': [90], '2.0.0': [2] },
};
const published = age => new Date(Date.now() - age * 86_400_000).toISOString();
const hash = (algorithm, data, encoding) => createHash(algorithm).update(data).digest(encoding);

function tarball(name, version, dependencies) {
  const body = Buffer.from(JSON.stringify({ name, version, dependencies }));
  const header = Buffer.alloc(512);
  for (const [text, offset] of [
    ['package/package.json', 0], ['0000644\0', 100], ['0000000\0', 108], ['0000000\0', 116],
    [`${body.length.toString(8).padStart(11, '0')}\0`, 124], ['00000000000\0', 136], ['        ', 148], ['0', 156], ['ustar\x0000', 257],
  ]) header.write(text, offset);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return gzipSync(Buffer.concat([header, body, Buffer.alloc(1536 - (body.length % 512))]));
}

let url;
const server = createServer((req, res) => {
  const path = decodeURIComponent(req.url);
  const [, name, version] = path.match(/^\/(?:simple\/|files\/)?(\w+)(?:\/-\/\w+-|-)?(\d+\.\d+\.\d+)?/) ?? [];
  const versions = Object.entries(registry[name] ?? {});
  const [, dependencies = {}] = registry[name]?.[version] ?? [];
  if (path.endsWith('.metadata')) {
    const requires = Object.entries(dependencies).map(([dep, range]) => `Requires-Dist: ${dep}${range.replace('^', '>=')}\n`);
    return res.end(`Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n${requires.join('')}`);
  }
  if (path.endsWith('.tgz')) return res.end(tarball(name, version, dependencies));
  if (!versions.length) return res.writeHead(404).end('{}');
  if (path.startsWith('/simple/')) {
    res.setHeader('content-type', 'application/vnd.pypi.simple.v1+json');
    return res.end(JSON.stringify({ meta: { 'api-version': '1.1' }, name, versions: Object.keys(registry[name]), files: versions.map(([v, [age]]) => {
      const filename = `${name}-${v}-py3-none-any.whl`;
      return { filename, url: `${url}/files/${filename}`, hashes: { sha256: hash('sha256', filename, 'hex') }, 'upload-time': published(age), 'core-metadata': true };
    }) }));
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({
    name, 'dist-tags': { latest: versions.at(-1)[0] }, time: Object.fromEntries(versions.map(([v, [age]]) => [v, published(age)])),
    versions: Object.fromEntries(versions.map(([v, [, deps = {}]]) => {
      const data = tarball(name, v, deps);
      return [v, { name, version: v, dependencies: deps, dist: { tarball: `${url}/${name}/-/${name}-${v}.tgz`, shasum: hash('sha1', data, 'hex'), integrity: `sha512-${hash('sha512', data, 'base64')}` } }];
    })),
  }));
});

const versionOf = tool => execFileSync(tool, ['--version'], { encoding: 'utf8' }).trim().replace(/^uv /, '').split(' ')[0];
const manifest = (dependencies, tool) => JSON.stringify({ name: 'app', version: '1.0.0', private: true, packageManager: tool && `${tool}@${versionOf(tool)}`, dependencies });
// The settings are the ones the README asks for. `age` is false to show what the same refresh picks without them.
const repositories = {
  npm: (dependencies, age) => ({ 'package.json': manifest(dependencies, 'npm'), 'package-lock.json': '{"lockfileVersion":3,"packages":{}}', '.npmrc': `registry=${url}/\n${age ? 'min-release-age=3\n' : ''}` }),
  pnpm: (dependencies, age) => ({ 'package.json': manifest(dependencies, 'pnpm'), 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n", '.npmrc': `registry=${url}/\n`, 'pnpm-workspace.yaml': `packages: []\n${age ? 'minimumReleaseAge: 4320\nminimumReleaseAgeStrict: true\n' : ''}` }),
  bun: (dependencies, age) => ({ 'package.json': manifest(dependencies), 'bun.lock': '{ "lockfileVersion": 1, "workspaces": {}, "packages": {} }', 'bunfig.toml': `[install]\nregistry = "${url}/"\n${age ? 'minimumReleaseAge = 259200\n' : ''}` }),
  uv: (dependencies, age) => ({
    'pyproject.toml': `[project]\nname = "app"\nversion = "1"\nrequires-python = ">=3.9"\ndependencies = [${Object.entries(dependencies).map(([name, range]) => `"${name}${range.startsWith('^') ? `~=${range.slice(1, -2)}` : `==${range}`}"`)}]\n[tool.uv]\nrequired-version = ">=0.9.17"\n${age ? 'exclude-newer = "3 days"\n' : ''}[[tool.uv.index]]\nurl = "${url}/simple"\ndefault = true\n`,
    'uv.lock': 'version = 1\nrequires-python = ">=3.9"\n',
  }),
};

/** Commits a repository, refreshes it the way Renovate does and returns the locked versions or the error. */
async function refresh(config, files) {
  const root = mkdtempSync(join(tmpdir(), 'renovate-refresh-'));
  const [origin, localDir, home] = ['origin', 'local', 'home'].map(name => join(root, name));
  try {
    for (const dir of [origin, localDir, home]) mkdirSync(dir);
    // An empty home keeps this machine's own package manager settings out of the result.
    process.env.HOME = home;
    for (const [file, content] of Object.entries(files)) writeFileSync(join(origin, file), content);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: origin, stdio: 'pipe' });
    git('init', '--quiet', '--initial-branch=main');
    git('add', '--all');
    git('commit', '--quiet', '--message=test');
    GlobalConfig.set({ localDir, cacheDir: join(root, 'cache'), containerbaseDir: join(root, 'containerbase'), binarySource: 'global' });
    await initRepo({ url: origin, defaultBranch: 'main', currentBranch: 'main' });
    await syncGit();
    const { packageFiles } = await extractAllDependencies(config);
    for (const dep of Object.values(packageFiles).flat().flatMap(({ deps }) => deps)) dep.updates = [];
    const { branches: [branch, ...rest] } = await branchifyUpgrades(config, packageFiles);
    assert(branch.isLockFileMaintenance && !rest.length);
    const direct = await getUpdatedPackageFiles({ ...branch, packageFiles, reuseExistingBranch: false });
    const npm = await getAdditionalFiles({ ...branch, ...direct, reuseExistingBranch: false }, packageFiles);
    const [lock] = [...direct.updatedArtifacts, ...npm.updatedArtifacts];
    const locked = Object.keys(registry).flatMap(name => Object.keys(registry[name]).filter(version => [
      `node_modules/${name}": {\n      "version": "${version}"`, `\n  ${name}@${version}:`, `"${name}@${version}"`, `name = "${name}"\nversion = "${version}"`,
    ].some(entry => lock && String(lock.contents).includes(entry))).map(version => `${name}@${version}`));
    return { automerge: branch.automerge, locked, errors: [...direct.artifactErrors, ...npm.artifactErrors].map(error => error.stderr) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

await init();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
url = `http://127.0.0.1:${server.address().port}`;
platforms.set('github', {});
setPlatformApi('github');
platformScmImpls.set('github', DefaultGitScm);
const preset = JSON.parse(readFileSync(new URL('v1/automerge.json', import.meta.url)));
const { config: resolved } = await resolveConfigPresets(preset);
const config = { ...mergeChildConfig(getConfig(), resolved), baseBranch: 'main', semanticCommits: 'disabled', errors: [], warnings: [] };
// Renovate moves this option to its global config before it reads a repository.
delete config.toolSettings;

const tools = process.argv.slice(2);
assert(tools.length && tools.every(tool => repositories[tool]), `Name at least one of: ${Object.keys(repositories).join(', ')}`);
for (const tool of tools) {
  const dependencies = { lib: '^1.0.0', ranged: '^1.0.0', exact: '1.0.0' };
  const guarded = await refresh(config, repositories[tool](dependencies, true));
  assert.deepEqual(guarded, { automerge: true, locked: ['lib@1.1.0', 'indirect@1.1.0', 'ranged@1.1.0', 'exact@1.0.0'], errors: [] }, tool);
  // Without the setting, npm drops the age Renovate passes as soon as one package has no version old enough.
  const open = await refresh(config, repositories[tool]({ ...dependencies, young: '^2.0.0' }, false));
  assert.deepEqual(open.locked, ['lib@1.2.0', 'indirect@1.2.0', 'ranged@1.1.0', 'exact@1.0.0', 'young@2.0.0'], tool);
  // With it, the refresh must fail instead of taking the young version.
  const blocked = await refresh(config, repositories[tool]({ ...dependencies, young: '^2.0.0' }, true));
  assert.deepEqual([blocked.locked, blocked.errors.length], [[], 1], tool);
  console.log(`${tool} ${versionOf(tool)}: held back two-day-old direct and indirect releases, failed when nothing was old enough, kept the exact version`);
}
server.closeAllConnections();
server.close();
