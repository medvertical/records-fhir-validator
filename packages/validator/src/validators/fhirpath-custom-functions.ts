import fhirpath from 'fhirpath';
import { findConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { isRecord } from '../core/profile-loader-utils.js';
import { createConformsToFunction, type ProfileConformanceLookup } from './fhirpath-as-operator-rewrite.js';
import { createDocumentFhirPathFunctions, unwrapFhirPathNavigable, unwrapFhirPathValue } from './fhirpath-document-functions.js';
import { resolveFunction, type FHIRPathEvaluationContext } from './fhirpath-sandbox.js';
import { highBoundaryFunction, htmlChecksFunction, lowBoundaryFunction } from './narrative-xhtml-rules.js';
import { makeSubsumesCacheSuffix } from './terminology-api-cache.js';
import type { TerminologyOperationCache } from './terminology-operation-cache.js';
import { ValueSetCache } from './valueset-cache.js';

/**
 * ISO 3166-1 country codes, hardcoded so `memberOf()` can decide the
 * ubiquitous address-country bindings without any terminology server.
 */

export const ISO_3166_1_ALPHA2 = new Set([
    'AD', 'AE', 'AF', 'AG', 'AI', 'AL', 'AM', 'AO', 'AQ', 'AR', 'AS', 'AT', 'AU', 'AW', 'AX', 'AZ',
    'BA', 'BB', 'BD', 'BE', 'BF', 'BG', 'BH', 'BI', 'BJ', 'BL', 'BM', 'BN', 'BO', 'BQ', 'BR', 'BS', 'BT', 'BV', 'BW', 'BY', 'BZ',
    'CA', 'CC', 'CD', 'CF', 'CG', 'CH', 'CI', 'CK', 'CL', 'CM', 'CN', 'CO', 'CR', 'CU', 'CV', 'CW', 'CX', 'CY', 'CZ',
    'DE', 'DJ', 'DK', 'DM', 'DO', 'DZ', 'EC', 'EE', 'EG', 'EH', 'ER', 'ES', 'ET', 'FI', 'FJ', 'FK', 'FM', 'FO', 'FR',
    'GA', 'GB', 'GD', 'GE', 'GF', 'GG', 'GH', 'GI', 'GL', 'GM', 'GN', 'GP', 'GQ', 'GR', 'GS', 'GT', 'GU', 'GW', 'GY',
    'HK', 'HM', 'HN', 'HR', 'HT', 'HU', 'ID', 'IE', 'IL', 'IM', 'IN', 'IO', 'IQ', 'IR', 'IS', 'IT', 'JE', 'JM', 'JO', 'JP',
    'KE', 'KG', 'KH', 'KI', 'KM', 'KN', 'KP', 'KR', 'KW', 'KY', 'KZ', 'LA', 'LB', 'LC', 'LI', 'LK', 'LR', 'LS', 'LT', 'LU', 'LV', 'LY',
    'MA', 'MC', 'MD', 'ME', 'MF', 'MG', 'MH', 'MK', 'ML', 'MM', 'MN', 'MO', 'MP', 'MQ', 'MR', 'MS', 'MT', 'MU', 'MV', 'MW', 'MX', 'MY', 'MZ',
    'NA', 'NC', 'NE', 'NF', 'NG', 'NI', 'NL', 'NO', 'NP', 'NR', 'NU', 'NZ', 'OM', 'PA', 'PE', 'PF', 'PG', 'PH', 'PK', 'PL', 'PM', 'PN', 'PR', 'PS', 'PT', 'PW', 'PY',
    'QA', 'RE', 'RO', 'RS', 'RU', 'RW', 'SA', 'SB', 'SC', 'SD', 'SE', 'SG', 'SH', 'SI', 'SJ', 'SK', 'SL', 'SM', 'SN', 'SO', 'SR', 'SS', 'ST', 'SV', 'SX', 'SY', 'SZ',
    'TC', 'TD', 'TF', 'TG', 'TH', 'TJ', 'TK', 'TL', 'TM', 'TN', 'TO', 'TR', 'TT', 'TV', 'TW', 'TZ', 'UA', 'UG', 'UM', 'US', 'UY', 'UZ', 'VA', 'VC', 'VE', 'VG', 'VI', 'VN', 'VU',
    'WF', 'WS', 'YE', 'YT', 'ZA', 'ZM', 'ZW'
]);

export const ISO_3166_1_ALPHA3 = new Set([
    'ABW', 'AFG', 'AGO', 'AIA', 'ALA', 'ALB', 'AND', 'ARE', 'ARG', 'ARM', 'ASM', 'ATA', 'ATF', 'ATG', 'AUS', 'AUT', 'AZE',
    'BDI', 'BEL', 'BEN', 'BES', 'BFA', 'BGD', 'BGR', 'BHR', 'BHS', 'BIH', 'BLM', 'BLR', 'BLZ', 'BMU', 'BOL', 'BRA', 'BRB', 'BRN', 'BTN', 'BVT', 'BWA',
    'CAF', 'CAN', 'CCK', 'CHE', 'CHL', 'CHN', 'CIV', 'CMR', 'COD', 'COG', 'COK', 'COL', 'COM', 'CPV', 'CRI', 'CUB', 'CUW', 'CXR', 'CYM', 'CYP', 'CZE',
    'DEU', 'DJI', 'DMA', 'DNK', 'DOM', 'DZA', 'ECU', 'EGY', 'ERI', 'ESH', 'ESP', 'EST', 'ETH', 'FIN', 'FJI', 'FLK', 'FRA', 'FRO', 'FSM',
    'GAB', 'GBR', 'GEO', 'GGY', 'GHA', 'GIB', 'GIN', 'GLP', 'GMB', 'GNB', 'GNQ', 'GRC', 'GRD', 'GRL', 'GTM', 'GUF', 'GUM', 'GUY',
    'HKG', 'HMD', 'HND', 'HRV', 'HTI', 'HUN', 'IDN', 'IMN', 'IND', 'IOT', 'IRL', 'IRN', 'IRQ', 'ISL', 'ISR', 'ITA', 'JAM', 'JEY', 'JOR', 'JPN',
    'KAZ', 'KEN', 'KGZ', 'KHM', 'KIR', 'KNA', 'KOR', 'KWT', 'LAO', 'LBN', 'LBR', 'LBY', 'LCA', 'LIE', 'LKA', 'LSO', 'LTU', 'LUX', 'LVA',
    'MAC', 'MAF', 'MAR', 'MCO', 'MDA', 'MDG', 'MDV', 'MEX', 'MHL', 'MKD', 'MLI', 'MLT', 'MMR', 'MNE', 'MNG', 'MNP', 'MOZ', 'MRT', 'MSR', 'MTQ', 'MUS', 'MWI', 'MYS', 'MYT',
    'NAM', 'NCL', 'NER', 'NFK', 'NGA', 'NIC', 'NIU', 'NLD', 'NOR', 'NPL', 'NRU', 'NZL', 'OMN', 'PAK', 'PAN', 'PCN', 'PER', 'PHL', 'PLW', 'PNG', 'POL', 'PRI', 'PRK', 'PRT', 'PRY', 'PSE', 'PYF',
    'QAT', 'REU', 'ROU', 'RUS', 'RWA', 'SAU', 'SDN', 'SEN', 'SGP', 'SGS', 'SHN', 'SJM', 'SLB', 'SLE', 'SLV', 'SMR', 'SOM', 'SPM', 'SRB', 'SSD', 'STP', 'SUR', 'SVK', 'SVN', 'SWE', 'SWZ', 'SXM', 'SYC', 'SYR',
    'TCA', 'TCD', 'TGO', 'THA', 'TJK', 'TKL', 'TKM', 'TLS', 'TON', 'TTO', 'TUN', 'TUR', 'TUV', 'TWN', 'TZA', 'UGA', 'UKR', 'UMI', 'URY', 'USA', 'UZB', 'VAT', 'VCT', 'VEN', 'VGB', 'VIR', 'VNM', 'VUT',
    'WLF', 'WSM', 'YEM', 'ZAF', 'ZMB', 'ZWE'
]);

export function iso3166QualifiedCodes(system: string): string[] {
    return [...ISO_3166_1_ALPHA2, ...ISO_3166_1_ALPHA3].map(code => `${system}|${code}`);
}

type Family = 'R4' | 'R5';
const projections = new Map<Family, ReturnType<typeof compileProjection>>();

function compileProjection(family: Family) {
  return fhirpath.compile({ base: 'Extension', expression: '$this' }, getFhirPathModel(family), {
    async: false, resolveInternalTypes: false,
  });
}

/** Preserve model-typed Extension nodes without exposing compilation or cache ownership. */
export function getExtensionProjection(context: unknown): ReturnType<typeof compileProjection> | undefined {
  if (!isRecord(context) || !isRecord(context.model)) return undefined;
  const family = context.model.version === 'r4' ? 'R4' : context.model.version === 'r5' ? 'R5' : undefined;
  if (!family) return undefined;
  let projection = projections.get(family);
  if (!projection) {
    projection = compileProjection(family);
    projections.set(family, projection);
  }
  return projection;
}

export { resolveFunction, type FHIRPathEvaluationContext } from './fhirpath-sandbox.js';

type ObjectRecord = Record<string, unknown>;

export const hasValueFunction = {
    fn: (inputs: unknown[]) => {
        if (inputs.length === 0) return [false];

        const value = inputs[0];
        if (value === null || value === undefined) return [false];
        if (typeof value === 'string' && value.trim() === '') return [false];
        if (Array.isArray(value) && value.length === 0) return [false];

        return [true];
    },
    arity: { 0: [] }
};

/**
 * Gets extension by URL
 * Used in constraints like: extension('http://hl7.org/fhir/StructureDefinition/patient-birthPlace')
 */
export function extensionFunction(this: unknown, input: unknown[], extensionUrl: string): unknown[] {
    const results: unknown[] = [];
    const project = getExtensionProjection(this);

    for (const item of input) {
        const rawItem = unwrapFhirPathNavigable(item);
        if (!isObjectRecord(rawItem)) continue;

        const extensions = Array.isArray(rawItem.extension) ? rawItem.extension : [];
        for (const ext of extensions) {
            if (isObjectRecord(ext) && ext.url === extensionUrl) {
                results.push(...(project ? project(ext) : [withNavigableChoiceValue(ext)]));
            }
        }
    }

    return results;
}

/**
 * fhirpath.js cannot map `.value` to the concrete `value[x]` key on the raw
 * objects this function returns (no TypeInfo), so expressions like
 * `extension(url).value.exists()` would always come back empty. Mirror the
 * concrete choice property onto `value` to keep navigation working.
 */
function withNavigableChoiceValue(ext: ObjectRecord): ObjectRecord {
    if ('value' in ext) return ext;
    const concreteKey = findConcreteChoiceProperty(ext, 'value');
    if (!concreteKey) return ext;
    return { ...ext, value: ext[concreteKey] };
}

export const extensionInvocationEntry = {
    fn: extensionFunction,
    arity: { 1: ['String'] },
};

export { conformsToFunction, createConformsToFunction } from './fhirpath-as-operator-rewrite.js';

/**
 * Missing local evidence stays unknown; any proved Coding member is sufficient.
 */
export function createMemberOfFunction(cache: ValueSetCache) {
    return {
      fn: (inputs: unknown[], args: unknown) => {
        if (inputs.length !== 1) return [];
        const valueSetUrl = Array.isArray(args) ? args[0] : args;
        if (typeof valueSetUrl !== 'string' || valueSetUrl.length === 0) return [];

        const isoCodes = valueSetUrl.includes('iso3166-1-2') ? ISO_3166_1_ALPHA2
            : valueSetUrl.includes('iso3166-1-3') ? ISO_3166_1_ALPHA3 : undefined;
        const expandedCodes = isoCodes ?? cache.getExpandedCodesForMembership(valueSetUrl);
        if (!expandedCodes || expandedCodes.size === 0) return [];

        let unknownCoding = false;
        for (const coding of extractCodesForMemberOf(inputs[0])) {
            if (!coding) {
                unknownCoding = true;
                continue;
            }
            if (isoCodes && coding.system && coding.system !== 'urn:iso:std:iso:3166') continue;
            const membershipKey = isoCodes || !coding.system ? coding.code : `${coding.system}|${coding.code}`;
            if (expandedCodes.has(membershipKey)) return [true];
        }
        return unknownCoding ? [] : [false];
      },
      arity: { 0: [], 1: ['String'] },
    };
}

type MemberOfCoding = { code: string; system?: string };

function* extractCodesForMemberOf(rawValue: unknown): Generator<MemberOfCoding | null> {
    try {
        const value = unwrapMemberOfValue(rawValue);
        if (typeof value === 'string') { yield { code: value }; return; }
        if (!isObjectRecord(value)) { yield null; return; }
        if (Object.getOwnPropertyDescriptor(value, 'code')) {
            yield extractMemberOfCoding(value);
            return;
        }
        const coding = Object.getOwnPropertyDescriptor(value, 'coding');
        if (!coding || !('value' in coding) || !Array.isArray(coding.value) || coding.value.length === 0) {
            yield null;
            return;
        }
        // Do not inspect later entries once a member has already been proved.
        for (let index = 0; index < coding.value.length; index++) {
            const entry = Object.getOwnPropertyDescriptor(coding.value, String(index));
            yield entry && 'value' in entry ? extractMemberOfCoding(entry.value) : null;
        }
    } catch { yield null; }
}

function extractMemberOfCoding(rawValue: unknown): MemberOfCoding | null {
    try {
        const value = unwrapMemberOfValue(rawValue);
        if (!isObjectRecord(value)) return null;
        const code = Object.getOwnPropertyDescriptor(value, 'code');
        const system = Object.getOwnPropertyDescriptor(value, 'system');
        if (!code || !('value' in code) || typeof code.value !== 'string') return null;
        if (system && (!('value' in system) || typeof system.value !== 'string' || system.value.length === 0)) return null;
        if (!system && 'system' in value) return null;
        return { code: code.value, system: system?.value };
    } catch { return null; }
}

function unwrapMemberOfValue(value: unknown): unknown {
    if (!isObjectRecord(value)) return value;
    const nodeType = Object.getOwnPropertyDescriptor(value, 'fhirNodeDataType');
    const nodeValue = Object.getOwnPropertyDescriptor(value, 'data');
    if (!nodeType || !nodeValue) return value;
    return 'value' in nodeType && 'value' in nodeValue ? nodeValue.value : undefined;
}

/**
 * subsumes() — synchronous best-effort check against the operation cache;
 * returns `[]` (undetermined) on cache miss.
 */
export function createSubsumesFunction(operationCache?: TerminologyOperationCache) {
    return {
      fn: (inputs: unknown[], args: unknown) => {
        if (inputs.length === 0) return [];

        const codeA = extractCodeForMemberOf(inputs[0]);
        const codeBArg = Array.isArray(args) ? args[0] : args;
        const codeB = extractCodeForMemberOf(codeBArg);
        if (!codeA || !codeB) return [];

        const system = codeA.system ?? codeB.system;
        if (!system || (codeA.system && codeB.system && codeA.system !== codeB.system)) {
            return [];
        }

        const outcome = operationCache?.findSubsumesBySuffix(
            makeSubsumesCacheSuffix(system, codeA.code, codeB.code),
        );
        if (outcome === undefined || outcome === 'unknown') return [];
        return [outcome === 'subsumes' || outcome === 'equivalent'];
      },
      // 'Any' (an evaluated value): fhirpath.js has no 'Coding' parameter
      // type, and an unknown name makes the whole invocation table invalid.
      arity: { 1: ['Any'] },
    };
}

/** Stateless compatibility function; composed validators inject their operation cache. */
export const subsumesFunction = createSubsumesFunction();

/**
 * Extract a `{code, system?}` pair from a FHIRPath value which may be a
 * plain string, a `Coding` object, or a `CodeableConcept`.
 */
function extractCodeForMemberOf(
    rawValue: unknown,
): { code: string; system?: string } | null {
    const value = unwrapFhirPathValue(rawValue);
    if (typeof value === 'string') return { code: value };
    if (!value || typeof value !== 'object') return null;

    const obj = value as Record<string, unknown>;

    if (typeof obj.code === 'string') {
        return {
            code: obj.code,
            system: typeof obj.system === 'string' ? obj.system : undefined,
        };
    }

    if (Array.isArray(obj.coding) && obj.coding.length > 0) {
        const first = obj.coding[0];
        if (isObjectRecord(first) && typeof first.code === 'string') {
            return {
                code: first.code,
                system: typeof first.system === 'string' ? first.system : undefined,
            };
        }
    }

    return null;
}

export const descendantsFunction = {
    fn: (inputs: unknown[]) => {
        if (inputs.length === 0) return [];

        const result: unknown[] = [];
        const visited = new WeakSet<object>();
        const stack = inputs
            .slice()
            .reverse()
            .map(value => ({ value, emit: false }));
        while (stack.length > 0) {
            const frame = stack.pop()!;
            const value = frame.value;
            if (value === null || value === undefined) continue;
            if (frame.emit) result.push(value);
            if (typeof value !== 'object' || visited.has(value)) continue;
            visited.add(value);

            const children = Array.isArray(value)
                ? value
                : Object.entries(value)
                    .filter(([key]) => !key.startsWith('_'))
                    .map(([, child]) => child);
            for (let index = children.length - 1; index >= 0; index--) {
                stack.push({ value: children[index], emit: true });
            }
        }

        return result;
    },
    arity: { 0: [] }
};

export const aggregateFunction = {
    fn: (inputs: unknown[], args: unknown) => {
        if (inputs.length === 0) return [];

        const requestedInit = Array.isArray(args) ? args[0] : args;
        const init = typeof requestedInit === 'number' ? requestedInit : 0;

        if (inputs.every((value): value is number => typeof value === 'number')) {
            return [inputs.reduce((acc, value) => acc + value, init)];
        }

        return inputs;
    },
    // 'Expr' is fhirpath.js's name for an unevaluated expression argument;
    // the misspelt 'Expression' invalidated the entire invocation table.
    arity: { 1: ['Expr'], 2: ['Expr', 'Any'] }
};

export const subsetOfFunction = {
    fn: (inputs: unknown[], args: unknown) => {
        if (inputs.length === 0) return [true]; // Empty is subset of everything
        const other = Array.isArray(args) ? args : [args];
        const collectionKey = createCollectionKey();
        const otherSet = new Set(other.map(collectionKey));
        return [inputs.every(value => otherSet.has(collectionKey(value)))];
    },
    arity: { 1: ['Any'] }
};

export const supersetOfFunction = {
    fn: (inputs: unknown[], args: unknown) => {
        const other = Array.isArray(args) ? args : [args];
        if (other.length === 0) return [true]; // Everything is superset of empty
        const collectionKey = createCollectionKey();
        const inputSet = new Set(inputs.map(collectionKey));
        return [other.every(value => inputSet.has(collectionKey(value)))];
    },
    arity: { 1: ['Any'] }
};

export { createBoundaryFunction, highBoundaryFunction, htmlChecksFunction, lowBoundaryFunction } from './narrative-xhtml-rules.js';

/**
 * Build the `userInvocationTable` for fhirpath.js `evaluate()` options.
 */
export function buildUserInvocationTable(
    rootResource: unknown,
    bundle?: unknown,
    cache: ValueSetCache = new ValueSetCache(),
    operationCache?: TerminologyOperationCache,
    profileConformance?: ProfileConformanceLookup,
    referenceResolver?: FHIRPathEvaluationContext['referenceResolver'],
) {
    // A raw datatype context is not wrapped by the library's extension().
    // Keep this adapter, but return model-typed Extension nodes for casts.
    return {
        resolve: resolveFunction({ rootResource, bundle, referenceResolver }),
        extension: extensionInvocationEntry,
        conformsTo: createConformsToFunction(profileConformance),
        memberOf: createMemberOfFunction(cache),
        subsumes: createSubsumesFunction(operationCache),
        htmlChecks: htmlChecksFunction,
        lowBoundary: lowBoundaryFunction,
        highBoundary: highBoundaryFunction,
        ...createDocumentFhirPathFunctions(rootResource, bundle, cache),
    };
}

function isObjectRecord(value: unknown): value is ObjectRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createCollectionKey(): (value: unknown) => string {
    const identities = new WeakMap<object, number>();
    let nextIdentity = 1;
    return value => {
        try {
            const serialized = JSON.stringify(value);
            if (serialized !== undefined) return `json:${serialized}`;
        } catch {
            // Cyclic in-memory graphs fall back to stable invocation-local identity.
        }
        if (typeof value === 'object' && value !== null) {
            let identity = identities.get(value);
            if (identity === undefined) {
                identity = nextIdentity++;
                identities.set(value, identity);
            }
            return `object:${identity}`;
        }
        return `${typeof value}:${String(value)}`;
    };
}

/**
 * FHIRPath Model Resolver
 *
 * Maps FHIR version to the correct fhirpath.js model context.
 * Single source of truth — used by constraint-validator, sd-fhirpath-executor,
 * and custom-rule-executor instead of hardcoding fhirpath_r4.
 */

export { getFhirPathModel } from '../core/fhirpath-context.js';
export type { FhirPathModel } from '../core/fhirpath-context.js';
