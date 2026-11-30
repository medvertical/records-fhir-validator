import type { StructureDefinition } from '../core/structure-definition-types.js';
import { bindingPinSource, withPinnedCanonicalSource, type PinnedBinding } from '../package/canonical-pin-scope.js';
import { lookupProfilePackageDirectory, lookupProfilePackageProvenance } from '../package/canonical-pin-provenance.js';
import {
  assessStoredExpansion, expandFiniteValueSet, type FiniteConcept, type FiniteTerminologyResolver,
} from './finite-valueset-expansion.js';
import { normalizeCodeSystemIdentity } from './code-system-canonical-aliases.js';
import type { ValueSetValidator } from './valueset-validator.js';
import type { ValueSet } from './valueset-types.js';

type Family = 'R4' | 'R5' | 'R6';
type Terminology = Pick<ValueSetValidator, 'getDefinitionLookup' | 'pinBindingToProfile' | 'expandValueSetResource'>;
type ValueSetReference = { canonical: string; profile: StructureDefinition };

const MAX_PROOF_CONCEPTS = 50_000;
const LOCAL_ONLY: FiniteTerminologyResolver = {
  valueSet: async () => null,
  codeSystem: async () => null,
};

export interface ComplianceValueSetLookup {
  sameReference(left: ValueSetReference, right: ValueSetReference): boolean;
  concepts(reference: ValueSetReference): Promise<FiniteConcept[] | null>;
}

export function complianceValueSetLookup(terminology: Terminology | undefined, family: Family): ComplianceValueSetLookup {
  const loader = terminology?.getDefinitionLookup().packageLoader;
  const pending = new WeakMap<StructureDefinition, Map<string, Promise<FiniteConcept[] | null>>>();
  const resolver: FiniteTerminologyResolver = loader ? {
    valueSet: canonical => loader.loadValueSetResource(canonical, family),
    codeSystem: (canonical, version) => loader.loadCodeSystem(canonical, family.slice(1), version),
  } : LOCAL_ONLY;

  async function concepts({ canonical, profile }: ValueSetReference): Promise<FiniteConcept[] | null> {
    const [url, version, extra] = canonical.split('|');
    if (!url || version === '' || extra !== undefined) return null;
    const contained = findContainedValueSet(url, profile);
    if (contained) {
      if (version && contained.version !== version) return null;
      const expansion = await expandFiniteValueSet(contained, resolver, MAX_PROOF_CONCEPTS);
      return expansion.coverage === 'complete' ? expansion.concepts : null;
    }
    if (!terminology || url.startsWith('#')) return null;

    const request: { valueSet: string; strength: 'required' } & PinnedBinding = { valueSet: canonical, strength: 'required' };
    const binding = await terminology.pinBindingToProfile(request, profile, family);
    return withPinnedCanonicalSource(binding[bindingPinSource], async () => {
      const reference = binding.valueSet;
      const definition = await resolver.valueSet(reference);
      if (definition) {
        const finite = await expandFiniteValueSet(definition, resolver, MAX_PROOF_CONCEPTS);
        if (finite.coverage === 'complete') return finite.concepts;
      }

      // Resolve an exact edition when local evidence identifies one. A
      // server's default expansion cannot replace a package's other edition.
      const remoteReference = definition?.version ? `${definition.url}|${definition.version}` : reference;
      const remote = await terminology.expandValueSetResource(remoteReference);
      if (!remote) return null;
      const evidence = definition ? { ...definition, expansion: remote.expansion } : remote;
      if (assessStoredExpansion(evidence, MAX_PROOF_CONCEPTS)?.coverage !== 'complete') return null;
      const finite = await expandFiniteValueSet(evidence, resolver, MAX_PROOF_CONCEPTS);
      return finite.coverage === 'complete' ? finite.concepts : null;
    });
  }

  return {
    sameReference(left, right) {
      const canonical = left.canonical;
      if (canonical !== right.canonical || canonical.startsWith('#')
        || findContainedValueSet(canonical.split('|')[0], left.profile)
        || findContainedValueSet(canonical.split('|')[0], right.profile)) return false;
      return lookupProfilePackageDirectory(left.profile) === lookupProfilePackageDirectory(right.profile)
        && JSON.stringify(lookupProfilePackageProvenance(left.profile)) === JSON.stringify(lookupProfilePackageProvenance(right.profile));
    },
    concepts(reference) {
      const { canonical, profile } = reference;
      let cached = pending.get(profile);
      if (!cached) {
        cached = new Map();
        pending.set(profile, cached);
      }
      const previous = cached.get(canonical);
      if (previous) return previous;
      const loaded = concepts(reference).catch(() => null);
      cached.set(canonical, loaded);
      return loaded;
    },
  };
}

export function compareFiniteValueSets(claimed: FiniteConcept[], derived: FiniteConcept[]): {
  extra: string[]; uncertain: boolean;
} {
  const exact = new Set<string>();
  const comparable = new Set<string>();
  const key = ({ system, code }: FiniteConcept, fold: boolean) =>
    JSON.stringify([system && normalizeCodeSystemIdentity(system), fold ? code.toLowerCase() : code]);
  for (const concept of claimed) {
    exact.add(JSON.stringify([key(concept, false), concept.version]));
    comparable.add(key(concept, true));
  }

  const extra: string[] = [];
  let uncertain = false;
  for (const concept of derived) {
    if (exact.has(JSON.stringify([key(concept, false), concept.version]))) continue;
    if (comparable.has(key(concept, true))) uncertain = true;
    else extra.push(concept.code);
  }
  return { extra: [...new Set(extra)].sort(), uncertain };
}

function findContainedValueSet(canonical: string, definition: StructureDefinition): ValueSet | undefined {
  if (!Array.isArray(definition.contained)) return undefined;
  const entry = definition.contained.find((item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
    const resource = item as Record<string, unknown>;
    return resource.resourceType === 'ValueSet'
      && (canonical.startsWith('#') ? resource.id === canonical.slice(1) : resource.url === canonical);
  }) as ValueSet | undefined;
  // Contained ValueSets can have just an id. The finite expansion resolver
  // uses a canonical to distinguish composed sets during recursion.
  return entry && (entry.url ? entry : { ...entry, url: canonical });
}
