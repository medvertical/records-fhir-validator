import fhirpath from 'fhirpath';
import { createRequire } from 'node:module';
import { findConcreteChoiceProperty } from '../core/fhir-primitive-sidecar.js';
import { getFhirPathModel } from '../core/fhirpath-context.js';
import { isRecord } from '../core/profile-loader-utils.js';
import { recordNumberSource } from '../input/fhir-xml-node-converter.js';
import { assertDecimalSourceAvailable, createConformsToFunction, unquoteFhirPathQuantityUnit, type ProfileConformanceLookup } from './fhirpath-as-operator-rewrite.js';
import {
    classifyTemporalInput,
    computeDecimalBoundary,
    computeTemporalBoundary,
    computeTemporalPrecision,
    createDocumentFhirPathFunctions,
    extractNumericLexeme,
    extractQuantityObjectNode,
    isFhirPathQuantityLiteral,
    isFhirPathResourceNode,
    isFpDecimal,
    isPlainQuantityLike,
    normalizeBoundaryPrecisionArg,
    parseBoundedDecimalLexeme,
    unwrapFhirPathNavigable,
    unwrapFhirPathValue,
    type BoundaryKind as BoundaryFunctionName,
} from './fhirpath-document-functions.js';
import { resolveFunction, type FHIRPathEvaluationContext } from './fhirpath-sandbox.js';
import { htmlChecksFunction } from './narrative-xhtml-rules.js';
import { makeSubsumesCacheSuffix } from './terminology-api-cache.js';
import type { TerminologyOperationCache } from './terminology-operation-cache.js';
import { convertUcumValue } from './ucum-quantity-conversion.js';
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

export { htmlChecksFunction } from './narrative-xhtml-rules.js';

type FhirVersion = 'R4' | 'R5' | 'R6';
type InvocationEntry = NonNullable<NonNullable<Parameters<typeof fhirpath.compile>[2]>['userInvocationTable']>[string];

const UCUM_SYSTEM = 'http://unitsofmeasure.org';
const DEFAULT_BOUNDARY_DECIMAL_PRECISION = 8;

const CALENDAR_UNIT_NORMALIZED: Record<string, string> = {
    year: 'year', years: 'year',
    month: 'month', months: 'month',
    week: 'week', weeks: 'week',
    day: 'day', days: 'day',
    hour: 'hour', hours: 'hour',
    minute: 'minute', minutes: 'minute',
    second: 'second', seconds: 'second',
    millisecond: 'millisecond', milliseconds: 'millisecond',
};

const CALENDAR_TO_UCUM: Record<string, string> = {
    week: 'wk',
    day: 'd',
    hour: 'h',
    minute: 'min',
    second: 's',
    millisecond: 'ms',
};

const FHIR_UCUM_TO_CALENDAR: Record<string, string> = {
    a: 'year',
    mo: 'month',
    wk: 'week',
    d: 'day',
    h: 'hour',
    min: 'minute',
    s: 'second',
    ms: 'millisecond',
};

const ABOVE_WEEK_CALENDAR_UNITS = new Set(['year', 'month']);

function cloneWithPrototype<T extends object>(source: T, overrides: Record<string, unknown>): T {
    const clone = Object.create(Object.getPrototypeOf(source) as object | null) as T;
    return Object.assign(clone, source, overrides);
}

/**
 * Pure-TS FHIRPath 2.0 / R5 `lowBoundary([precision])` and `highBoundary([precision])`
 * supporting Decimal, Integer, Quantity (literals & FHIR Quantity datatypes),
 * Date, DateTime (with R5 +14:00 / -12:00 default timezone offsets), and Time.
 */
export function createBoundaryFunction(
    name: BoundaryFunctionName,
    _fhirVersion: FhirVersion = 'R5',
): InvocationEntry {
    const isHigh = name === 'highBoundary';
    return {
        fn: (inputs: unknown[], precision?: unknown): unknown[] => {
            assertDecimalSourceAvailable(inputs);
            if (inputs.length === 0) return [];
            if (inputs.length > 1) throw new Error(`${name}() requires a singleton input collection`);

            const normPrec = normalizeBoundaryPrecisionArg(precision, name);
            if (normPrec.kind === 'empty' || normPrec.kind === 'invalid') return [];
            const explicitPrecision = normPrec.kind === 'value' ? normPrec.value : undefined;
            const decPrecision = explicitPrecision ?? DEFAULT_BOUNDARY_DECIMAL_PRECISION;

            const item = inputs[0];
            if (isFhirPathResourceNode(item) && (item.data === null || item.data === undefined)) {
                return [];
            }

            if (isFhirPathQuantityLiteral(item)) {
                assertDecimalSourceAvailable([item.value]);
                const lexeme = extractNumericLexeme(item.value);
                if (lexeme === null) return [];
                const bound = computeDecimalBoundary(lexeme, name, decPrecision);
                if (!bound) return [];
                return [cloneWithPrototype(item, {
                    value: bound,
                    asStr: `${bound.asStr} ${item.unit}`,
                })];
            }

            const qtyNode = extractQuantityObjectNode(item);
            if (qtyNode) {
                const rawValue = qtyNode.data.value;
                if (rawValue === undefined || rawValue === null) return [];
                assertDecimalSourceAvailable([rawValue]);
                const lexeme = extractNumericLexeme(rawValue, qtyNode.data, 'value');
                if (lexeme === null) return [];
                const bound = computeDecimalBoundary(lexeme, name, decPrecision);
                if (!bound) return [];
                const numericBound = bound.toNumber();
                const updatedData: ObjectRecord = { ...qtyNode.data, value: numericBound };
                recordNumberSource(updatedData, 'value', bound.asStr, numericBound);
                return [cloneWithPrototype(qtyNode.node, {
                    data: updatedData,
                    _convertedDataReady: false,
                    convertedData: undefined,
                })];
            }

            if (isPlainQuantityLike(item)) {
                const rawValue = item.value;
                if (rawValue === undefined || rawValue === null) return [];
                assertDecimalSourceAvailable([rawValue]);
                const lexeme = extractNumericLexeme(rawValue, item, 'value');
                if (lexeme === null) return [];
                const bound = computeDecimalBoundary(lexeme, name, decPrecision);
                if (!bound) return [];
                const numericBound = bound.toNumber();
                const updated: ObjectRecord = { ...item, value: numericBound };
                recordNumberSource(updated, 'value', bound.asStr, numericBound);
                return [updated];
            }

            const numericLexeme = extractNumericLexeme(item);
            if (numericLexeme !== null) {
                const bound = computeDecimalBoundary(numericLexeme, name, decPrecision);
                return bound ? [bound] : [];
            }

            const temporal = classifyTemporalInput(item);
            if (temporal) {
                const bound = computeTemporalBoundary(temporal, isHigh, explicitPrecision);
                return bound !== null ? [bound] : [];
            }

            return [];
        },
        arity: { 0: [], 1: ['Integer'] },
        internalStructures: true,
    };
}

export const lowBoundaryFunction = createBoundaryFunction('lowBoundary');
export const highBoundaryFunction = createBoundaryFunction('highBoundary');

/**
 * Pure-TS FHIRPath 2.0 / R5 `precision()` on Decimal (preserving raw JSON/XML
 * decimal trailing zeros where available), Integer, Date, DateTime, and Time.
 */
export const precisionFunction: InvocationEntry = {
    fn: (inputs: unknown[]): unknown[] => {
        assertDecimalSourceAvailable(inputs);
        if (inputs.length === 0) return [];
        if (inputs.length > 1) throw new Error('precision() requires a singleton input collection');

        const item = inputs[0];
        if (isFhirPathResourceNode(item) && (item.data === null || item.data === undefined)) {
            return [];
        }

        const numericLexeme = extractNumericLexeme(item);
        if (numericLexeme !== null) {
            const parsed = parseBoundedDecimalLexeme(numericLexeme);
            if (!parsed) return [];
            return [Math.max(0, parsed.fracDigits.length - parsed.exponent)];
        }

        const temporal = classifyTemporalInput(item);
        if (temporal) {
            const prec = computeTemporalPrecision(temporal);
            return prec !== null ? [prec] : [];
        }

        return [];
    },
    arity: { 0: [] },
    internalStructures: true,
};

type ComparableOperand =
    | { kind: 'ucum'; code: string; mappedCalendarUnit?: string }
    | { kind: 'calendar'; unit: string }
    | { kind: 'coded'; system: string | undefined; code: string }
    | { kind: 'free-unit'; unit: string };

function isValidUcumCode(code: string): boolean {
    if (!code) return false;
    const ucum = Reflect.get(fhirpath, 'ucumUtils') as { validateUnitString?: (u: string) => unknown } | undefined;
    if (typeof ucum?.validateUnitString === 'function') {
        const res = ucum.validateUnitString(code);
        if (isObjectRecord(res) && typeof res.status === 'string') {
            return res.status === 'valid';
        }
    }
    return convertUcumValue(1, code, code) !== null;
}

function areUcumCodesCommensurable(leftCode: string, rightCode: string): boolean {
    if (!isValidUcumCode(leftCode) || !isValidUcumCode(rightCode)) return false;
    if (leftCode === rightCode) return true;
    return convertUcumValue(1, leftCode, rightCode) !== null;
}

function extractComparableOperand(rawItem: unknown): ComparableOperand | 'empty' | null {
    if (isFhirPathResourceNode(rawItem) && (rawItem.data === null || rawItem.data === undefined)) {
        return 'empty';
    }
    if (isFhirPathQuantityLiteral(rawItem)) {
        const rawUnit = rawItem.unit;
        if (Object.hasOwn(CALENDAR_UNIT_NORMALIZED, rawUnit)) {
            return { kind: 'calendar', unit: CALENDAR_UNIT_NORMALIZED[rawUnit] };
        }
        return { kind: 'ucum', code: unquoteFhirPathQuantityUnit(rawUnit) };
    }

    const qtyNode = extractQuantityObjectNode(rawItem);
    const qtyRecord = qtyNode ? qtyNode.data : (isPlainQuantityLike(rawItem) ? rawItem : undefined);
    if (qtyRecord) {
        if (qtyRecord.comparator !== undefined) return null;
        const val = unwrapFhirPathValue(qtyRecord.value);
        const validNumber = (typeof val === 'number' && Number.isFinite(val)) || isFpDecimal(val);
        if (!validNumber) return null;

        const system = typeof qtyRecord.system === 'string' && qtyRecord.system.length > 0
            ? qtyRecord.system
            : undefined;
        const code = typeof qtyRecord.code === 'string' && qtyRecord.code.length > 0
            ? qtyRecord.code
            : undefined;
        const unit = typeof qtyRecord.unit === 'string' && qtyRecord.unit.length > 0
            ? qtyRecord.unit
            : undefined;

        if (system === UCUM_SYSTEM && code !== undefined) {
            const mapped = Object.hasOwn(FHIR_UCUM_TO_CALENDAR, code)
                ? FHIR_UCUM_TO_CALENDAR[code]
                : undefined;
            return { kind: 'ucum', code, ...(mapped ? { mappedCalendarUnit: mapped } : {}) };
        }
        if (code !== undefined) {
            if (system === undefined) {
                return isValidUcumCode(code) ? { kind: 'ucum', code } : { kind: 'coded', system: undefined, code };
            }
            return { kind: 'coded', system, code };
        }
        if (unit !== undefined) {
            if (system === UCUM_SYSTEM) {
                return { kind: 'ucum', code: unit };
            }
            if (system === undefined && Object.hasOwn(CALENDAR_UNIT_NORMALIZED, unit)) {
                return { kind: 'calendar', unit: CALENDAR_UNIT_NORMALIZED[unit] };
            }
            return { kind: 'free-unit', unit };
        }
        return { kind: 'ucum', code: '1' };
    }

    const unwrapped = unwrapFhirPathValue(rawItem);
    if ((typeof unwrapped === 'number' && Number.isFinite(unwrapped))
        || typeof unwrapped === 'bigint'
        || isFpDecimal(unwrapped)) {
        return { kind: 'ucum', code: '1' };
    }
    if (isFhirPathQuantityLiteral(unwrapped)) {
        const rawUnit = unwrapped.unit;
        if (Object.hasOwn(CALENDAR_UNIT_NORMALIZED, rawUnit)) {
            return { kind: 'calendar', unit: CALENDAR_UNIT_NORMALIZED[rawUnit] };
        }
        return { kind: 'ucum', code: unquoteFhirPathQuantityUnit(rawUnit) };
    }
    return null;
}

function evaluateOperandsComparable(left: ComparableOperand, right: ComparableOperand): boolean {
    if (left.kind === 'calendar' && right.kind === 'calendar') {
        return true;
    }
    if (left.kind === 'calendar' && right.kind === 'ucum') {
        if (ABOVE_WEEK_CALENDAR_UNITS.has(left.unit)) {
            return right.mappedCalendarUnit !== undefined;
        }
        const leftUcum = CALENDAR_TO_UCUM[left.unit];
        return leftUcum !== undefined && areUcumCodesCommensurable(leftUcum, right.code);
    }
    if (left.kind === 'ucum' && right.kind === 'calendar') {
        return evaluateOperandsComparable(right, left);
    }
    if (left.kind === 'ucum' && right.kind === 'ucum') {
        return areUcumCodesCommensurable(left.code, right.code);
    }
    if (left.kind === 'coded' && right.kind === 'coded') {
        return left.system === right.system && left.code === right.code;
    }
    if (left.kind === 'free-unit' && right.kind === 'free-unit') {
        return left.unit === right.unit;
    }
    return false;
}

/**
 * Pure-TS FHIRPath 2.0 / R5 `comparable(quantity)` using bundled UCUM unit
 * commensurability (`@lhncbc/ucum-lhc`) and FHIRPath calendar-duration rules.
 */
export const comparableFunction: InvocationEntry = {
    fn: (inputs: unknown[], otherArg?: unknown): unknown[] => {
        if (inputs.length === 0) return [];
        if (inputs.length > 1) throw new Error('comparable() requires a singleton input collection');

        const otherItems = Array.isArray(otherArg)
            ? otherArg
            : (otherArg === undefined ? [] : [otherArg]);
        if (otherItems.length === 0) return [];
        if (otherItems.length > 1) throw new Error('comparable() argument must be a singleton collection');

        const left = extractComparableOperand(inputs[0]);
        const right = extractComparableOperand(otherItems[0]);
        if (left === 'empty' || right === 'empty') return [];
        if (!left || !right) return [false];
        return [evaluateOperandsComparable(left, right)];
    },
    arity: { 1: ['Any'] },
    internalStructures: true,
};

interface FhirPathRuntimeWithR5Defaults {
    compile: typeof fhirpath.compile;
    evaluate: typeof fhirpath.evaluate;
    recordsR5SpecFunctionsWrapped?: true;
}

function installDefaultR5SpecFunctions(): void {
    const req = createRequire(import.meta.url);
    const runtime = req('fhirpath') as FhirPathRuntimeWithR5Defaults;
    if (runtime.recordsR5SpecFunctionsWrapped) return;

    const defaults: Record<string, InvocationEntry> = {
        lowBoundary: lowBoundaryFunction,
        highBoundary: highBoundaryFunction,
        comparable: comparableFunction,
        precision: precisionFunction,
    };
    const origCompile = runtime.compile;
    const origEvaluate = runtime.evaluate;
    type CompileOpts = Parameters<typeof origCompile>[2];
    type EvalOpts = Parameters<typeof origEvaluate>[4];

    const withDefaults = (opts: { userInvocationTable?: Record<string, unknown> } | undefined): Record<string, unknown> => {
        const existing = opts?.userInvocationTable;
        if (existing
            && Object.hasOwn(existing, 'lowBoundary')
            && Object.hasOwn(existing, 'highBoundary')
            && Object.hasOwn(existing, 'comparable')
            && Object.hasOwn(existing, 'precision')) {
            return opts as Record<string, unknown>;
        }
        return {
            ...(opts ?? {}),
            userInvocationTable: { ...defaults, ...(existing ?? {}) },
        };
    };

    runtime.compile = ((...args: Parameters<typeof origCompile>) => {
        const compiled = origCompile(args[0], args[1], withDefaults(args[2]) as CompileOpts);
        return ((data: unknown, env?: unknown, additional?: { userInvocationTable?: Record<string, unknown> }) =>
            Reflect.apply(compiled as (...callArgs: unknown[]) => unknown, undefined, [
                data,
                env,
                additional?.userInvocationTable ? withDefaults(additional) : additional,
            ])) as ReturnType<typeof origCompile>;
    }) as typeof origCompile;

    runtime.evaluate = ((...args: Parameters<typeof origEvaluate>) =>
        origEvaluate(args[0], args[1], args[2], args[3], withDefaults(args[4]) as EvalOpts)) as typeof origEvaluate;

    runtime.recordsR5SpecFunctionsWrapped = true;
}

installDefaultR5SpecFunctions();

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
        comparable: comparableFunction,
        precision: precisionFunction,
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
