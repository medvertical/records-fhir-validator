export interface CodingSystemUriHygieneIssue {
  severity: 'error' | 'warning' | 'information';
  code: string;
  message: string;
  path: string;
  details: Record<string, unknown>;
}

const CANONICAL_HTTP_ONLY_SYSTEM_PATTERNS: readonly RegExp[] = [
  /^https:\/\/loinc\.org\/?$/i,
  /^https:\/\/snomed\.info\/sct\/?$/i,
  /^https:\/\/unitsofmeasure\.org\/?$/i,
  /^https:\/\/terminology\.hl7\.org\//i,
  /^https:\/\/hl7\.org\/fhir\//i,
  /^https:\/\/www\.whocc\.no\/atc(?:\/|$)/i,
  /^https:\/\/www\.nlm\.nih\.gov\/research\/umls\/rxnorm(?:\/|$)/i,
];

const VALUESET_URL_IN_SYSTEM_PATTERN = /^https?:\/\/[^/\s]+\/(?:[^/\s]+\/)*ValueSet\/[^/\s]+/i;
const PIPE_VERSION_IN_SYSTEM_PATTERN = /^((?:https?:\/\/|urn:)[^|\s]+)\|([^\s|]+)$/;

/**
 * Detect common Coding.system URI defects that often slip past unbound or
 * extensible terminology checks (FHIR Failure Pattern #30):
 * 1. Canonical `|version` appended to `Coding.system` instead of `Coding.version`.
 * 2. A `ValueSet` canonical URL placed in `Coding.system`.
 * 3. `https://` used for standard code systems whose canonical URI uses `http://`.
 */
export function codingSystemUriIssue(
  value: Record<string, unknown>,
  path: string,
): CodingSystemUriHygieneIssue | undefined {
  if (typeof value.system !== 'string') return undefined;
  const system = value.system;
  const code = typeof value.code === 'string' ? value.code : '';
  const systemPath = `${path}.system`;

  const pipeMatch = PIPE_VERSION_IN_SYSTEM_PATTERN.exec(system);
  if (pipeMatch) {
    const suggestedSystem = pipeMatch[1]!;
    const suggestedVersion = pipeMatch[2]!;
    return {
      severity: 'error',
      code: 'terminology-code-invalid',
      message: `Coding.system '${system}' embeds a version suffix; move '${suggestedVersion}' into Coding.version and use '${suggestedSystem}'`,
      path: systemPath,
      details: {
        code,
        system,
        reason: 'system-contains-version',
        fieldPath: systemPath,
        suggestedSystem,
        suggestedVersion,
        fixHint: `Set Coding.system to '${suggestedSystem}' and place '${suggestedVersion}' in Coding.version.`,
      },
    };
  }

  if (VALUESET_URL_IN_SYSTEM_PATTERN.test(system)) {
    return {
      severity: 'error',
      code: 'terminology-coding-system-valueset',
      message: `Coding.system '${system}' appears to be a ValueSet URL rather than a CodeSystem URI`,
      path: systemPath,
      details: {
        code,
        system,
        valueSetUrl: system,
        reason: 'system-is-valueset-url',
        fieldPath: systemPath,
        fixHint: `Replace ValueSet URL '${system}' in Coding.system with the underlying CodeSystem canonical URI.`,
      },
    };
  }

  if (CANONICAL_HTTP_ONLY_SYSTEM_PATTERNS.some(pattern => pattern.test(system))) {
    const suggestedSystem = `http://${system.slice('https://'.length)}`;
    return {
      severity: 'warning',
      code: 'terminology-code-invalid',
      message: `Coding.system '${system}' uses 'https://' instead of canonical URI '${suggestedSystem}'`,
      path: systemPath,
      details: {
        code,
        system,
        reason: 'system-scheme-https',
        fieldPath: systemPath,
        suggestedSystem,
        fixHint: `Use canonical URI '${suggestedSystem}' in Coding.system; FHIR code system URIs are case- and scheme-sensitive.`,
      },
    };
  }

  return undefined;
}
