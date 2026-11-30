import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

const CLOSED_RECORDS_ROOT_NAMES = new Set(['records', 'rest-express']);

/** Only this byte-pinned, import-free runtime asset is owned outside src/. */
export async function isPinnedValidatorRuntimeImport(root, file, specifier) {
  if (file !== 'packages/validator/src/validators/ucum-validator.ts'
    || specifier !== '../../vendor/ucum22.cjs') return false;
  let handle;
  try {
    const path = resolve(root, 'packages/validator/vendor/ucum22.cjs');
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== 105111 || await realpath(path) !== path) return false;
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) return false;
    const bytes = Buffer.alloc(105112);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    return size === 105111 && createHash('sha256').update(bytes.subarray(0, size)).digest('hex')
      === 'a3421d46c8396649bbe4cdde03eada0d0440cf5731e313ee6b231e63761d7fed';
  } catch { return false; }
  finally { await handle?.close(); }
}

/**
 * Inspect the workspace-root publication policy without touching the filesystem.
 *
 * The legacy name remains recognized so older release commits are still audited
 * correctly when the export tooling is run from a historical checkout.
 */
export function inspectRootPackagePolicy(rootPackage) {
  const violations = [];
  const isClosedRecordsMonorepo = CLOSED_RECORDS_ROOT_NAMES.has(rootPackage?.name);

  if (
    isClosedRecordsMonorepo
    && (rootPackage.private !== true || rootPackage.license !== 'UNLICENSED')
  ) {
    violations.push('root package must remain private + UNLICENSED');
  } else if (!isClosedRecordsMonorepo && rootPackage?.private !== true) {
    violations.push('public repo workspace root must remain private');
  }

  return violations;
}
