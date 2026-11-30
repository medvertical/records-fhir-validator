import { ValueSetCache } from './valueset-cache.js';
import { ValueSetPackageLoader } from './valueset-package-loader.js';
import { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';

export function createIsolatedSlicingValueSetLoader(
  terminologyPackageDirectories?: readonly string[],
): ValueSetPackageLoader {
  // ValueSetPackageLoader expands home placeholders itself. Keeping loader
  // creation side-effect free also prevents concurrent validations from
  // observing a temporarily deleted process-wide environment variable.
  return new ValueSetPackageLoader(
    new ValueSetCache(),
    terminologyPackageDirectories !== undefined
      ? new ValueSetPackageResourceAccess([...terminologyPackageDirectories])
      : undefined,
  );
}
