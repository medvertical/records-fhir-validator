import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { vendorRoot, verifyUcumAuthority } from './ucum22-authority.mjs';

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'records-ucum22-integrity-'));
  try {
    await cp(vendorRoot, root, { recursive: true, dereference: false });
    await run(root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

async function changeManifest(root, update) {
  const path = join(root, 'ucum22.manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  update(manifest);
  await writeFile(path, JSON.stringify(manifest));
}

test('verifies the versioned runtime and all three pinned public inputs', async () => {
  const result = await verifyUcumAuthority();
  assert.equal(result.runtimeFiles, 3);
  assert.equal(result.sourceInputs, 3);
});

test('detects generated runtime tampering', async () => fixture(async root => {
  await writeFile(join(root, 'ucum22.cjs'), 'module.exports = {};');
  await assert.rejects(verifyUcumAuthority({ root }), /integrity mismatch/);
}));

test('detects definition tampering', async () => fixture(async root => {
  await writeFile(join(root, 'source/ucum-2.2-essence.xml'), '<root/>');
  await assert.rejects(verifyUcumAuthority({ root }), /integrity mismatch/);
}));

test('rejects replacing the official source receipt', async () => fixture(async root => {
  await changeManifest(root, manifest => { manifest.sourceInputs[1].sha256 = '0'.repeat(64); });
  await assert.rejects(verifyUcumAuthority({ root }), /receipt is invalid/);
}));

test('rejects unknown paths and duplicate artifact identities', async () => fixture(async root => {
  await changeManifest(root, manifest => { manifest.runtimeFiles[1].file = '../outside'; });
  await assert.rejects(verifyUcumAuthority({ root }), /file set changed/);
  await changeManifest(root, manifest => { manifest.runtimeFiles[1].file = 'ucum22.cjs'; });
  await assert.rejects(verifyUcumAuthority({ root }), /file set changed/);
}));

test('does not follow a runtime symlink', async () => fixture(async root => {
  await rm(join(root, 'ucum22.cjs'));
  await symlink(join(vendorRoot, 'ucum22.cjs'), join(root, 'ucum22.cjs'));
  await assert.rejects(verifyUcumAuthority({ root }));
}));

test('does not follow a source directory symlink', async () => fixture(async root => {
  await rm(join(root, 'source'), { recursive: true });
  await symlink(join(vendorRoot, 'source'), join(root, 'source'));
  await assert.rejects(verifyUcumAuthority({ root }), /directory is not regular/);
}));

test('permits packed consumers to verify runtime without shipping compiler inputs', async () => fixture(async root => {
  await rm(join(root, 'source'), { recursive: true });
  const result = await verifyUcumAuthority({ root, sources: false });
  assert.equal(result.runtimeFiles, 3);
  assert.equal(result.sourceInputs, 0);
  await assert.rejects(verifyUcumAuthority({ root }));
}));
