import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';

/**
 * A discriminator path may traverse a reference: `item.resolve().code` reads
 * the Reference at `item`, resolves it, and evaluates `code` on the target.
 * `resolve()` and `$this.resolve()` read the sliced element itself.
 */
export interface ResolveDiscriminatorStep {
  /** Where the Reference lives relative to the sliced element; `$this` for the element itself. */
  referencePath: string;
  /** Path evaluated on the resolved target; empty for the target as a whole. */
  remainder: string;
}

const RESOLVE_CALL = 'resolve()';

/** Translate a choice cast to its SD path or its concrete FHIR JSON property; keep Resource type filters intact. */
export function normalizeChoiceDiscriminatorPath(path: string, representation: 'definition' | 'instance'): string {
  return path.replace(/([A-Za-z][A-Za-z0-9]*)\.ofType\((?:FHIR\.)?([A-Za-z][A-Za-z0-9]*)\)/g,
    (match, property: string, type: string) => {
      if (KNOWN_FHIR_RESOURCE_TYPES.has(type) || type === 'Resource' || type === 'DomainResource') {
        return representation === 'definition' ? property : match;
      }
      return representation === 'definition'
        ? `${property}[x]`
        : `${property}${type[0].toUpperCase()}${type.slice(1)}`;
    });
}

export function splitResolveDiscriminatorPath(path: string): ResolveDiscriminatorStep | null {
  const normalized = path.startsWith('$this.') ? path.slice('$this.'.length) : path;
  const marker = normalized.indexOf(RESOLVE_CALL);
  if (marker === -1) return null;
  const head = normalized.slice(0, marker);
  if (head !== '' && !head.endsWith('.')) return null;
  return {
    referencePath: head === '' ? '$this' : head.slice(0, -1),
    remainder: normalized.slice(marker + RESOLVE_CALL.length).replace(/^\./, ''),
  };
}

export function normalizeDiscriminatorPath(path: string): string {
  return path.startsWith('$this.resolve()')
    ? `resolve()${path.slice('$this.resolve()'.length)}`
    : path;
}

export function normalizeChildConstraintPath(path: string): string {
  return normalizeChoiceDiscriminatorPath(path.startsWith('$this.') ? path.slice('$this.'.length) : path, 'definition');
}

/** Return false when `path` filters a property by a FHIR Resource type excluded by the slice's type specs. */
export function resourceOfTypeFilterAllowsSlice(
  path: string,
  getTypeCodes: (property: string) => string[],
): boolean {
  const match = path.match(/(?:^\$this\.)?([A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)*)\.ofType\((?:FHIR\.)?([A-Za-z][A-Za-z0-9]*)\)/);
  if (!match || !KNOWN_FHIR_RESOURCE_TYPES.has(match[2])) return true;
  const codes = getTypeCodes(match[1]);
  return codes.length === 0 || codes.some(code => code === match[2] || code === 'Resource' || code === 'DomainResource');
}

export function candidateChildConstraintPaths(childPath: string): string[] {
  const paths: string[] = [];
  let current = childPath;
  while (current) {
    paths.push(current);
    const dot = current.lastIndexOf('.');
    if (dot === -1) break;
    current = current.slice(0, dot);
  }
  return paths;
}
