import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const vendorRoot = fileURLToPath(new URL('../vendor/', import.meta.url));
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const runtimeNames = ['ucum22.cjs', 'ucum22.d.cts', 'UCUM22.NOTICE.md'];
const sourceDigests = new Map([
  ['source/ucum-lhc-7.1.10.tgz', '80c117aa3bbfa5f000ec323de99038cb90e1b35cf0468fb8e9683f50654dad0f'],
  ['source/ucum-2.2-essence.xml', 'dfccea1b5dc284245ebae97edd1dc03c45864da4e87df55bc9851797b4fd0b61'],
  ['source/ucum-nlm-2.1-essence.xml', '1be859ec4b6ce29f67cf052e1693c3cdb52347bbc1d79218d7ccf66b6f291841'],
]);
const allowedNames = new Set([...runtimeNames, ...sourceDigests.keys(), 'ucum22.manifest.json']);

/** Fixed relative names and bounded, regular, non-symlink inputs only. */
export async function readAuthorityFile(root, file, limit = 1024 * 1024) {
  if (!allowedNames.has(file)) throw new Error('Unknown UCUM authority file');
  for (const directory of [root, dirname(join(root, file))]) {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('UCUM authority directory is not regular');
  }
  const handle = await open(join(root, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('UCUM authority input is not a bounded regular file');
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > limit) throw new Error('UCUM authority input exceeded its byte limit');
    return bytes.subarray(0, offset);
  } finally { await handle.close(); }
}

export async function verifyUcumAuthority({ root = vendorRoot, sources = true } = {}) {
  const manifestBytes = await readAuthorityFile(root, 'ucum22.manifest.json', 64 * 1024);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest.schema !== 'records.ucum-syntax-authority.v1' || manifest.ucumVersion !== '2.2'
    || manifest.caseSensitive !== true || manifest.backend?.version !== '7.1.10'
    || manifest.backend?.name !== '@lhncbc/ucum-lhc'
    || manifest.officialDefinition?.sha256 !== sourceDigests.get('source/ucum-2.2-essence.xml')
    || manifest.officialDefinition?.atoms !== 312 || manifest.officialDefinition?.prefixes !== 24
    || manifest.generation?.runtimeImports !== 0 || manifest.generation?.runtimeEval !== false
    || manifest.generation?.esbuildVersion !== '0.28.1' || manifest.generation?.target !== 'node20'
    || manifest.scope?.unitStringValidation !== true || manifest.scope?.clinicalCorrectnessClaimed !== false
    || manifest.scope?.numericConversionsExposed !== false || manifest.scope?.finiteValueSetMembershipImplied !== false
    || !Array.isArray(manifest.runtimeFiles) || !Array.isArray(manifest.sourceInputs)) {
    throw new Error('UCUM authority manifest does not describe the supported syntax authority');
  }
  const checkRecords = async (records, names, pinned) => {
    if (records.length !== names.length || new Set(records.map(record => record.file)).size !== names.length
      || names.some(name => !records.some(record => record.file === name))) throw new Error('UCUM authority file set changed');
    for (const record of records) {
      if (!Number.isSafeInteger(record.bytes) || record.bytes < 1 || !/^[a-f0-9]{64}$/.test(record.sha256)
        || (pinned && pinned.get(record.file) !== record.sha256)) throw new Error('UCUM authority receipt is invalid');
      const bytes = await readAuthorityFile(root, record.file);
      if (record.bytes !== bytes.length || sha256(bytes) !== record.sha256) throw new Error(`UCUM authority integrity mismatch: ${record.file}`);
    }
  };
  await checkRecords(manifest.runtimeFiles, runtimeNames);
  if (sources) await checkRecords(manifest.sourceInputs, [...sourceDigests.keys()], sourceDigests);
  return { manifest, manifestSha256: sha256(manifestBytes), runtimeFiles: runtimeNames.length,
    sourceInputs: sources ? sourceDigests.size : 0 };
}
