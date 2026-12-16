/**
 * Measure and MeasureReport business rules:
 *  - Group/population/stratifier code & presence rules
 *  - CQL library resolution & compiled ELM checks when a supporting registry is available
 *  - ShareableMeasure publication rules (`forPublication: true`)
 *  - Ratio MeasureReport unit warning on `measureScore`
 */

import type { ValidationIssue, ValidationSeverity } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';

type FhirRecord = Record<string, unknown>;
export type SupportingLookup = (resourceType: string, canonicalOrRef: string) => FhirRecord | null;
export { validateMeasureReportDefinition } from './measure-report-rules.js';

export interface MeasureValidationOptions {
  forPublication?: boolean;
  lookupSupporting?: SupportingLookup;
}

const CQL_IDENTIFIER_LANGUAGE = 'text/cql.identifier';
const CQL_LANGUAGES = new Set([
  'text/cql', 'text/cql-identifier', 'text/cql.identifier', 'text/cql-expression',
]);
const CQF_LIBRARY = 'http://hl7.org/fhir/StructureDefinition/cqf-library';
const ELM_CONTENT_TYPES = new Set(['application/elm+xml', 'application/elm+json']);
const SHAREABLE_MEASURE_FIELDS: ReadonlyArray<{ field: string; word: string }> = [
  { field: 'version', word: 'is mandatory, but it is not present' },
  { field: 'name', word: 'should be present, but it is not' },
  { field: 'title', word: 'is mandatory, but it is not present' },
  { field: 'experimental', word: 'is mandatory, but it is not present' },
  { field: 'description', word: 'is mandatory, but it is not present' },
  { field: 'publisher', word: 'is mandatory, but it is not present' },
];

export function validateMeasureDefinition(
  measure: FhirRecord,
  options?: MeasureValidationOptions,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const report = (
    code: string,
    path: string,
    message: string,
    severity: ValidationSeverity = 'warning',
    details?: Record<string, unknown>,
  ) => {
    issues.push(createValidationIssue({
      code, path, resourceType: 'Measure', customMessage: message, severityOverride: severity, details,
    }));
  };

  const groups = records(measure.group);
  if (groups.length === 0) {
    report('measure-groups-missing', 'Measure', 'A measure should contain at least one group');
    return issues;
  }

  const libraryUrls = collectLibraryUrls(measure);
  const namesLibrary = libraryUrls.length > 0;
  const resolvedLibraries = options?.lookupSupporting
    ? resolveMeasureLibraries(measure, libraryUrls, options.lookupSupporting)
    : undefined;

  groups.forEach((group, groupIndex) => {
    const groupPath = `Measure.group[${groupIndex}]`;
    if (groups.length > 1 && group.code === undefined) {
      report('measure-group-code-missing', groupPath, 'Groups should have codes when there is more than one group');
    }
    const populations = records(group.population);
    if (populations.length === 0) {
      report('measure-group-population-missing', groupPath, 'Measure Groups should have at least one population');
    }
    populations.forEach((population, index) => {
      const popPath = `${groupPath}.population[${index}]`;
      if (populations.length > 1 && population.code === undefined) {
        report('measure-population-code-missing', popPath,
          'A measure group population should have a code when there is more than one population');
      }
      if (resolvedLibraries !== undefined) {
        checkCqlCriteria(population.criteria, `${popPath}.criteria`, resolvedLibraries, report);
      }
    });
    const stratifiers = records(group.stratifier);
    stratifiers.forEach((stratifier, index) => {
      const stratifierPath = `${groupPath}.stratifier[${index}]`;
      if (stratifiers.length > 1 && stratifier.code === undefined) {
        report('measure-stratifier-code-missing', stratifierPath,
          'A measure group stratifier should have a code when there is more than one population');
      }
      if (resolvedLibraries !== undefined) {
        checkCqlCriteria(stratifier.criteria, `${stratifierPath}.criteria`, resolvedLibraries, report);
        records(stratifier.component).forEach((component, compIdx) => {
          checkCqlCriteria(
            component.criteria,
            `${stratifierPath}.component[${compIdx}].criteria`,
            resolvedLibraries,
            report,
          );
        });
      } else {
        const criteria = isRecord(stratifier.criteria) ? stratifier.criteria : undefined;
        if (criteria && typeof criteria.language === 'string' && criteria.language === CQL_IDENTIFIER_LANGUAGE && !namesLibrary
          && !(typeof criteria.reference === 'string' && criteria.reference.length > 0)) {
          report('measure-criteria-cql-library-missing', `${stratifierPath}.criteria`,
            'No Library or expression reference is declared for this CQL identifier criterion', 'error');
        }
      }
    });
  });

  if (resolvedLibraries !== undefined) {
    records(measure.supplementalData).forEach((item, index) => {
      checkCqlCriteria(item.criteria, `Measure.supplementalData[${index}].criteria`, resolvedLibraries, report);
    });
  }

  if (options?.forPublication) {
    validateShareableMeasure(measure, report);
  }
  return issues;
}

function checkCqlCriteria(
  rawCriteria: unknown,
  criteriaPath: string,
  resolvedLibraries: FhirRecord[],
  report: (code: string, path: string, message: string, severity?: ValidationSeverity) => void,
): void {
  const criteria = isRecord(rawCriteria) ? rawCriteria : undefined;
  if (!criteria || typeof criteria.language !== 'string' || !CQL_LANGUAGES.has(criteria.language)) return;
  if (typeof criteria.reference === 'string' && criteria.reference.length > 0) return;
  if (resolvedLibraries.length === 0) {
    report('measure-criteria-cql-library-missing', criteriaPath, 'No CQL Libraries found on this Measure', 'error');
    return;
  }
  for (const lib of resolvedLibraries) {
    const content = records(lib.content);
    const hasCql = content.some(c => typeof c.contentType === 'string' && c.contentType.startsWith('text/cql'));
    const hasElm = content.some(c => typeof c.contentType === 'string' && ELM_CONTENT_TYPES.has(c.contentType));
    if (hasCql && !hasElm) {
      const libRef = typeof lib.url === 'string' ? lib.url : (typeof lib.id === 'string' ? lib.id : 'Library');
      report('measure-library-no-elm', criteriaPath, `Warning in ${libRef}: No compiled version of CQL found`, 'warning');
    }
  }
  if (typeof criteria.expression !== 'string') return;
  const target = parseCqlExpressionTarget(criteria.expression, criteria.language);
  if (!target) return;
  if (target.namespace) {
    checkQualifiedCqlTarget(target.namespace, target.name, criteriaPath, resolvedLibraries, report);
  } else if (resolvedLibraries.length === 1) {
    const elm = extractElmMetadata(resolvedLibraries[0]);
    if (elm.definitions !== null && !elm.definitions.has(target.name)) {
      const lib = resolvedLibraries[0];
      const libRef = typeof lib.url === 'string' ? lib.url : (typeof lib.id === 'string' ? lib.id : 'Library');
      report('measure-criteria-cql-function-not-found', criteriaPath,
        `The function ${target.name} does not exist in the library ${libRef}`, 'error');
    }
  }
}

function checkQualifiedCqlTarget(
  namespace: string,
  name: string,
  criteriaPath: string,
  resolvedLibraries: FhirRecord[],
  report: (code: string, path: string, message: string, severity?: ValidationSeverity) => void,
): void {
  const entries = resolvedLibraries.map(lib => ({ lib, elm: extractElmMetadata(lib) }));
  const matched = entries.find(entry => libraryMatchesNamespace(entry.lib, namespace, entry.elm.identifierId));
  if (!matched) {
    report('measure-criteria-cql-namespace-not-found', criteriaPath,
      `No matching Library found for the namespace ${namespace}`, 'error');
    return;
  }
  if (matched.elm.definitions !== null && !matched.elm.definitions.has(name)) {
    const libRef = typeof matched.lib.url === 'string'
      ? matched.lib.url
      : (typeof matched.lib.id === 'string' ? matched.lib.id : namespace);
    report('measure-criteria-cql-function-not-found', criteriaPath,
      `The function ${name} does not exist in the library ${libRef}`, 'error');
  }
}

function parseCqlExpressionTarget(
  expression: string,
  language: string,
): { namespace?: string; name: string } | null {
  const trimmed = expression.trim();
  if (!trimmed) return null;
  const qualified = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\.(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))$/);
  if (qualified) {
    return { namespace: qualified[1], name: qualified[2] ?? qualified[3] };
  }
  if (language === 'text/cql-identifier' || language === 'text/cql.identifier') {
    const unqualified = trimmed.match(/^(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))$/);
    if (unqualified) {
      return { name: unqualified[1] ?? unqualified[2] };
    }
  }
  return null;
}

function extractElmMetadata(lib: FhirRecord): { identifierId?: string; definitions: Set<string> | null } {
  let identifierId: string | undefined;
  let definitions: Set<string> | null = null;
  for (const attachment of records(lib.content)) {
    if (typeof attachment.contentType !== 'string' || typeof attachment.data !== 'string' || !attachment.data) continue;
    if (!ELM_CONTENT_TYPES.has(attachment.contentType)) continue;
    const text = Buffer.from(attachment.data, 'base64').toString('utf8');
    if (attachment.contentType === 'application/elm+xml') {
      const idMatch = text.match(/<identifier\b[^>]*\bid="([^"]+)"/);
      if (idMatch && !identifierId) identifierId = decodeXmlEntities(idMatch[1]);
      const stmtsMatch = text.match(/<statements\b[^>]*>([\s\S]*?)<\/statements>/);
      if (stmtsMatch) {
        const names: Set<string> = definitions ?? new Set<string>();
        const defPattern = /<def\b[^>]*\bname="([^"]+)"/g;
        let match: RegExpExecArray | null;
        while ((match = defPattern.exec(stmtsMatch[1])) !== null) {
          names.add(decodeXmlEntities(match[1]));
        }
        definitions = names;
      }
    } else if (attachment.contentType === 'application/elm+json') {
      try {
        const parsed = JSON.parse(text) as {
          library?: { identifier?: { id?: unknown }; statements?: { def?: Array<{ name?: unknown }> } };
        };
        if (typeof parsed?.library?.identifier?.id === 'string' && !identifierId) {
          identifierId = parsed.library.identifier.id;
        }
        const defs = parsed?.library?.statements?.def;
        if (Array.isArray(defs)) {
          const names: Set<string> = definitions ?? new Set<string>();
          for (const item of defs) {
            if (typeof item?.name === 'string') names.add(item.name);
          }
          definitions = names;
        }
      } catch {
        // Malformed ELM JSON cannot prove definition presence or absence.
      }
    }
  }
  return { identifierId, definitions };
}

function libraryMatchesNamespace(lib: FhirRecord, namespace: string, elmId?: string): boolean {
  if (lib.name === namespace || lib.id === namespace || elmId === namespace) return true;
  if (typeof lib.url === 'string' && lib.url.length > 0) {
    const bare = lib.url.split('|', 1)[0].replace(/\/+$/, '');
    const trailing = bare.slice(bare.lastIndexOf('/') + 1);
    if (trailing === namespace) return true;
  }
  return false;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function validateShareableMeasure(
  measure: FhirRecord,
  report: (
    code: string,
    path: string,
    message: string,
    severity?: ValidationSeverity,
    details?: Record<string, unknown>,
  ) => void,
): void {
  for (const { field, word } of SHAREABLE_MEASURE_FIELDS) {
    const val = measure[field];
    const missing = val === undefined || val === null || val === '';
    if (missing) {
      report(
        `measure-shareable-missing-${field}`,
        'Measure',
        `Published measures SHOULD conform to the ShareableMeasure profile, which says that the element Measure.${field} ${word}`,
        'warning',
        { publicationAdvisory: true },
      );
    }
  }
}

function collectLibraryUrls(measure: FhirRecord): string[] {
  const urls: string[] = [];
  if (Array.isArray(measure.library)) {
    for (const entry of measure.library) {
      if (typeof entry === 'string' && entry.length > 0) urls.push(entry);
    }
  }
  for (const ext of records(measure.extension)) {
    if (ext.url === CQF_LIBRARY && typeof ext.valueCanonical === 'string' && ext.valueCanonical.length > 0) {
      urls.push(ext.valueCanonical);
    }
  }
  return urls;
}

function resolveMeasureLibraries(
  measure: FhirRecord,
  urls: string[],
  lookup: SupportingLookup,
): FhirRecord[] {
  const libs: FhirRecord[] = [];
  for (const url of urls) {
    const found = lookup('Library', url);
    if (found) libs.push(found);
  }
  for (const contained of records(measure.contained)) {
    if (contained.resourceType !== 'Library') continue;
    const content = records(contained.content);
    if (content.some(c => typeof c.contentType === 'string' && (c.contentType.startsWith('text/cql') || ELM_CONTENT_TYPES.has(c.contentType)))) {
      libs.push(contained);
    }
  }
  return libs;
}

function records(value: unknown): FhirRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function isRecord(value: unknown): value is FhirRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
