import { AsyncLocalStorage } from 'node:async_hooks';
import { derivePackagePinContext, resolvePinnedCanonicalSource } from '../package/canonical-pin-context.js';
import { currentPinnedCanonicalSource, withPinnedCanonicalSource } from '../package/canonical-pin-scope.js';
import type { ValueSet } from './valueset-types.js';
import type { FhirVersion } from './valueset-package-utils.js';
import type { ValueSetPackageResourceAccess } from './valueset-package-resource-access.js';

const activeParentValueSet = new AsyncLocalStorage<ValueSet | undefined>();

/** Track the enclosing ValueSet so nested CodeSystem/ValueSet lookups inherit its package closure. */
export function withParentValueSet<T>(valueSet: ValueSet | undefined, run: () => T): T {
  return valueSet ? activeParentValueSet.run(valueSet, run) : run();
}

/**
 * Resolve a referenced canonical (CodeSystem or nested ValueSet) along the
 * enclosing ValueSet's package dependency closure when no explicit pin is
 * already active for that canonical.
 */
export async function withValueSetClosurePin<T>(
  packageResources: ValueSetPackageResourceAccess,
  explicitValueSet: ValueSet | undefined,
  canonical: string,
  fhirVersion: FhirVersion | undefined,
  requestedVersion: string | undefined,
  run: (resolvedVersion: string | undefined) => Promise<T>,
): Promise<T> {
  const active = currentPinnedCanonicalSource();
  if (active?.canonical === canonical) return run(requestedVersion);

  const owner = explicitValueSet ?? activeParentValueSet.getStore();
  const publication = owner ? await packageResources.getPublicationContext(owner) : undefined;
  if (!publication?.packageName || !publication.packageVersion) return run(requestedVersion);

  const directories = packageResources.getPackageDirectories();
  const context = await derivePackagePinContext(directories, {
    name: publication.packageName,
    version: publication.packageVersion,
  });
  const pin = context
    ? await resolvePinnedCanonicalSource(directories, context, canonical, fhirVersion)
    : null;
  if (pin && (!requestedVersion || pin.version === requestedVersion)) {
    return withPinnedCanonicalSource(pin, () => run(requestedVersion ?? pin.version));
  }
  return run(requestedVersion);
}
