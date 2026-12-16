import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ElementType } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';
import { BundleReferenceResolver } from '../reference/bundle-reference-resolver.js';

const VALID_AGGREGATION_MODES = new Set(['contained', 'referenced', 'bundled']);
const sharedBundleResolver = new BundleReferenceResolver();

export function extractAllowedAggregationModes(referenceTypes: readonly ElementType[]): Set<string> | null {
  if (referenceTypes.length === 0) return null;
  const union = new Set<string>();
  for (const type of referenceTypes) {
    const modes = Array.isArray(type.aggregation)
      ? type.aggregation.filter((mode): mode is string => typeof mode === 'string' && VALID_AGGREGATION_MODES.has(mode))
      : [];
    // Any Reference alternative without aggregation constraints allows every locality.
    if (modes.length === 0) return null;
    for (const mode of modes) union.add(mode);
  }
  return union.size > 0 ? union : null;
}

export function validateReferenceAggregation(params: {
  reference: string;
  path: string;
  resourceType: string;
  profileUrl?: string;
  allowedModes: ReadonlySet<string>;
  enclosingBundle?: Record<string, unknown>;
  bundleResolver?: BundleReferenceResolver;
  enforceOutsideBundles?: boolean;
}): ValidationIssue | null {
  const {
    reference,
    path,
    resourceType,
    profileUrl,
    allowedModes,
    enclosingBundle,
    bundleResolver,
    enforceOutsideBundles,
  } = params;
  const resolver = bundleResolver ?? sharedBundleResolver;

  let locality: 'contained' | 'bundled' | 'external';
  let allowed: boolean;
  if (reference.startsWith('#')) {
    locality = 'contained';
    allowed = allowedModes.has('contained');
  } else if (enclosingBundle && resolver.resolveBundleReference(reference, enclosingBundle).resolved) {
    locality = 'bundled';
    // In FHIR resource-aggregation-mode, 'bundled' is a specialization of 'referenced'.
    allowed = allowedModes.has('bundled') || allowedModes.has('referenced');
  } else {
    locality = 'external';
    allowed = allowedModes.has('referenced') || (!enclosingBundle && enforceOutsideBundles === false && allowedModes.has('bundled'));
  }

  if (allowed) return null;

  const allowedList = [...allowedModes].sort();
  return createValidationIssue({
    code: 'reference-aggregation-invalid',
    path,
    resourceType,
    profile: profileUrl,
    customMessage:
      `Reference is ${locality} which isn't supported by the specified aggregation mode(s) ` +
      `for the reference (${[...allowedModes].join(', ')})`,
    details: {
      reference,
      actualAggregation: locality,
      allowedAggregation: allowedList,
    },
    severityOverride: 'error',
    aspectOverride: 'reference',
  });
}
