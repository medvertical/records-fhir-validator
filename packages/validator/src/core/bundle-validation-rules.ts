/**
 * Resolves profile URLs targeted by HL7 `-bundle` validation rules (e.g.
 * `Patient:0`, `*:0`, or `Patient`) for each Bundle entry.
 */

export interface BundleValidationRule {
  rule: string;
  profile: string;
}

export function resolveBundleEntryRuleProfiles(
  entries: ReadonlyArray<unknown>,
  entryIndex: number,
  resourceType: string,
  rules: ReadonlyArray<BundleValidationRule> | undefined,
): string[] {
  if (!rules?.length || !resourceType) return [];

  let typeOccurrenceIndex = 0;
  for (let i = 0; i < entryIndex; i++) {
    const prev = entries[i];
    if (
      prev
      && typeof prev === 'object'
      && 'resource' in prev
      && (prev as { resource?: { resourceType?: unknown } }).resource?.resourceType === resourceType
    ) {
      typeOccurrenceIndex++;
    }
  }

  const profiles = new Set<string>();
  for (const entryRule of rules) {
    const rule = entryRule?.rule?.trim();
    const profile = entryRule?.profile?.trim();
    if (!rule || !profile) continue;

    const colonIndex = rule.indexOf(':');
    if (colonIndex >= 0) {
      const targetType = rule.slice(0, colonIndex).trim();
      const targetIndexStr = rule.slice(colonIndex + 1).trim();
      if (!/^\d+$/.test(targetIndexStr)) continue;
      const targetIndex = Number.parseInt(targetIndexStr, 10);
      if (
        (targetType === '*' && entryIndex === targetIndex)
        || (targetType === resourceType && typeOccurrenceIndex === targetIndex)
      ) {
        profiles.add(profile);
      }
      continue;
    }

    if (rule === '*' || rule === resourceType) {
      profiles.add(profile);
    }
  }

  return [...profiles];
}
