import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `npm i @nanomind/daemon` installs onnxruntime-node and everything it depends
// on. The advisory for adm-zip covers 0.6.0 and every release before it, and
// onnxruntime-node 1.24.3 asked for `adm-zip ^0.5.16`. These tests read
// package.json and package-lock.json only: no install and no network.

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const lock = readJson(join(root, 'package-lock.json'));
const DAEMON = 'packages/nanomind-daemon';
const RUNTIME = 'onnxruntime-node';
const manifest = readJson(join(root, DAEMON, 'package.json'));

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
// The newest adm-zip release the advisory covers.
const LAST_COVERED_ADM_ZIP = [0, 6, 0];

/**
 * The package-lock.json key that `name` resolves to when the package at
 * `fromKey` requires it: the nearest node_modules directory at or above
 * `fromKey` that holds it, as Node resolves a bare specifier. A workspace
 * link resolves to the workspace directory it points at.
 */
function resolveFrom(fromKey, name) {
  for (let dir = fromKey; ; dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '') {
    const key = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
    const entry = lock.packages[key];
    if (entry) return entry.link ? entry.resolved : key;
    if (!dir) return undefined;
  }
}

/**
 * Every package an install of the daemon brings in, as package-lock.json
 * keys: the daemon's dependencies and theirs, without the daemon's
 * devDependencies. An optional dependency the lock file does not hold is
 * left out; a required one that is missing fails.
 */
function installedTree() {
  const seen = new Set();
  const queue = [DAEMON];
  while (queue.length > 0) {
    const key = queue.pop();
    const entry = lock.packages[key];
    const edges = [
      ...Object.keys(entry.dependencies ?? {}).map((name) => ({ name, optional: false })),
      ...Object.keys(entry.optionalDependencies ?? {}).map((name) => ({ name, optional: true })),
    ];
    for (const { name, optional } of edges) {
      const resolved = resolveFrom(key, name);
      if (!resolved) {
        assert.ok(optional, `package-lock.json holds no ${name} for ${key}`);
        continue;
      }
      if (!seen.has(resolved)) {
        seen.add(resolved);
        queue.push(resolved);
      }
    }
  }
  return [...seen];
}

const packageName = (key) => key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);

function isNewerThan(version, floor) {
  const parts = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  assert.ok(parts, `${version} is not a version number`);
  for (let i = 0; i < 3; i++) {
    const difference = Number(parts[i + 1]) - floor[i];
    if (difference !== 0) return difference > 0;
  }
  return false;
}

describe('the onnxruntime-node that @nanomind/daemon installs', () => {
  it('is pinned to one exact version in the daemon\'s package.json', () => {
    const pin = manifest.dependencies?.[RUNTIME];
    assert.ok(pin, `${DAEMON}/package.json declares ${RUNTIME} as a dependency`);
    assert.match(
      pin,
      EXACT_VERSION,
      `${RUNTIME} is pinned to "${pin}"; the pin is one exact version, with no range, tag or prefix`,
    );
  });

  it('is recorded in package-lock.json at the pinned version', () => {
    const pin = manifest.dependencies?.[RUNTIME];
    assert.equal(
      lock.packages[DAEMON]?.dependencies?.[RUNTIME],
      pin,
      `package-lock.json entry for ${DAEMON}; run npm install --package-lock-only`,
    );
    const resolved = resolveFrom(DAEMON, RUNTIME);
    assert.ok(resolved, `package-lock.json holds ${RUNTIME} for ${DAEMON}`);
    assert.equal(lock.packages[resolved].version, pin, `version of ${resolved} in package-lock.json`);
  });

  it('is pinned by no other package of this repository at a different version', () => {
    const pin = manifest.dependencies?.[RUNTIME];
    const others = Object.entries(lock.packages)
      .filter(([key]) => !key.includes('node_modules/'))
      .flatMap(([key, entry]) =>
        ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
          .filter((field) => entry[field]?.[RUNTIME] !== undefined && entry[field][RUNTIME] !== pin)
          .map((field) => `${key || '.'} ${field}: ${entry[field][RUNTIME]}`),
      );
    assert.deepEqual(others, [], `every package that depends on ${RUNTIME} pins ${pin}`);
  });
});

describe('the adm-zip that @nanomind/daemon installs', () => {
  const tree = installedTree();

  it('is looked for in a tree that holds onnxruntime-node', () => {
    assert.ok(
      tree.some((key) => packageName(key) === RUNTIME),
      `the walk of package-lock.json from ${DAEMON} reaches ${RUNTIME}`,
    );
  });

  it('is newer than 0.6.0 wherever the tree resolves to one', () => {
    const covered = tree
      .filter((key) => packageName(key) === 'adm-zip')
      .map((key) => ({ key, version: lock.packages[key].version }))
      .filter(({ version }) => !isNewerThan(version, LAST_COVERED_ADM_ZIP));
    assert.deepEqual(
      covered,
      [],
      `adm-zip ${LAST_COVERED_ADM_ZIP.join('.')} and earlier are covered by an advisory that npm audit reports as high`,
    );
  });
});
