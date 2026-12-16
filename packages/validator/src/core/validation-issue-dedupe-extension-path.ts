import type { ValidationIssue } from '@records-fhir/validation-types';
import { hasBundleEntryResourceIdentity } from './validation-issue-dedupe-common.js';

export const INDEXED_EXTENSION_SELECTOR_RE = /(?:^|\.)(?:extension|modifierExtension)\[\d+\]/;
export const URL_EXTENSION_SELECTOR_RE = /(?:^|\.)(?:extension|modifierExtension)\[url=(?:'[^']*'|"[^"]*")\]/;
const ANY_EXTENSION_SELECTOR_RE = /((?:^|\.)(?:extension|modifierExtension))\[(?:\d+|url=(?:'[^']*'|"[^"]*"))\]/g;

export function hasExtensionSelectorPath(path: string): boolean {
  return INDEXED_EXTENSION_SELECTOR_RE.test(path) || URL_EXTENSION_SELECTOR_RE.test(path);
}

export function normalizeDeclaredExtensionPath(path: string): string {
  return path.replace(ANY_EXTENSION_SELECTOR_RE, '$1');
}

export function isCrossSelectorExtensionMatch(existingPath: string, incomingPath: string): boolean {
  return (INDEXED_EXTENSION_SELECTOR_RE.test(existingPath) && URL_EXTENSION_SELECTOR_RE.test(incomingPath))
    || (URL_EXTENSION_SELECTOR_RE.test(existingPath) && INDEXED_EXTENSION_SELECTOR_RE.test(incomingPath));
}

export function preferCrossSelectorExtensionIssue(
  candidate: ValidationIssue,
  existing: ValidationIssue,
  preferRebasedBundleEntryIssue: (candidate: ValidationIssue, existing: ValidationIssue) => boolean,
): boolean {
  if (preferRebasedBundleEntryIssue(candidate, existing)) return true;
  if (hasBundleEntryResourceIdentity(existing.path ?? '') && !hasBundleEntryResourceIdentity(candidate.path ?? '')) {
    return false;
  }
  return URL_EXTENSION_SELECTOR_RE.test(candidate.path ?? '') && INDEXED_EXTENSION_SELECTOR_RE.test(existing.path ?? '');
}
