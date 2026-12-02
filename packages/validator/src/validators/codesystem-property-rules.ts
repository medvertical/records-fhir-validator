import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import {
  HL7_CONCEPT_PROPERTY_NAMESPACE,
  HL7_KNOWN_CONCEPT_PROPERTIES,
} from './terminology-resource-utils.js';

type FhirRecord = Record<string, unknown>;

export interface ConceptNode {
  concept: FhirRecord;
  path: string;
}

const HL7_STANDARD_PROPERTY_TYPES: Record<string, string> = {
  status: 'code',
  inactive: 'boolean',
  effectiveDate: 'dateTime',
  deprecationDate: 'dateTime',
  retirementDate: 'dateTime',
  notSelectable: 'boolean',
  parent: 'code',
  child: 'code',
  partOf: 'code',
  synonym: 'code',
  comment: 'string',
  comments: 'string',
  itemWeight: 'decimal',
};

const PROPERTY_VALUE_FIELDS: Array<[string, string]> = [
  ['valueCode', 'code'],
  ['valueCoding', 'Coding'],
  ['valueString', 'string'],
  ['valueInteger', 'integer'],
  ['valueBoolean', 'boolean'],
  ['valueDateTime', 'dateTime'],
  ['valueDecimal', 'decimal'],
];

/**
 * Validate `CodeSystem.property` declarations (duplicates, standard URI/code/type)
 * and `concept.property` / `concept.designation` semantics.
 */
export function validateCodeSystemPropertyAndDesignationRules(
  codeSystem: FhirRecord,
  conceptNodes: ConceptNode[],
  fhirVersion: 'R4' | 'R5' | 'R6',
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const declaredByCode = validateDeclaredCodeSystemProperties(codeSystem, fhirVersion, issues);
  validateConceptDesignationsAndProperties(codeSystem, conceptNodes, declaredByCode, issues);
  return issues;
}

function validateDeclaredCodeSystemProperties(
  codeSystem: FhirRecord,
  fhirVersion: 'R4' | 'R5' | 'R6',
  issues: ValidationIssue[],
): Map<string, { type?: string; uri?: string }> {
  const declaredProps = Array.isArray(codeSystem.property) ? codeSystem.property : [];
  const seenCodes = new Set<string>();
  const seenUris = new Set<string>();
  const declaredByCode = new Map<string, { type?: string; uri?: string }>();

  for (let index = 0; index < declaredProps.length; index++) {
    const property = toRecord(declaredProps[index]);
    if (!property) continue;
    const code = getString(property.code);
    const uri = getString(property.uri);
    const propType = getString(property.type);
    const path = `CodeSystem.property[${index}]`;

    if (code) {
      if (seenCodes.has(code)) {
        issues.push(createValidationIssue({
          code: 'business-rule-cs-property-duplicate-code', path, resourceType: 'CodeSystem',
          customMessage: `A property is already defined with the code '${code}'`, severityOverride: 'error',
        }));
      } else {
        seenCodes.add(code);
        declaredByCode.set(code, { type: propType, uri });
      }
    }

    if (code && !uri) {
      if (HL7_KNOWN_CONCEPT_PROPERTIES.has(code)) {
        issues.push(createValidationIssue({
          code: 'business-rule-cs-property-standard-uri',
          path,
          resourceType: 'CodeSystem',
          customMessage:
            `This property has only the standard code ('${code}') but not the standard URI ` +
            `'${HL7_CONCEPT_PROPERTY_NAMESPACE}${code}', so it has no clearly defined meaning in the terminology ecosystem`,
          severityOverride: 'warning',
        }));
        const expectedType = HL7_STANDARD_PROPERTY_TYPES[code];
        if (propType && expectedType && propType !== expectedType) {
          issues.push(createValidationIssue({
            code: 'business-rule-cs-property-type',
            path,
            resourceType: 'CodeSystem',
            customMessage: `Wrong type '${propType}': The code '${code}' identifies a property that has the type '${expectedType}'`,
            severityOverride: 'warning',
          }));
        }
      } else {
        issues.push(createValidationIssue({
          code: 'tx-codesystem-property-no-uri',
          path,
          resourceType: 'CodeSystem',
          customMessage:
            `This property has only a code ('${code}') and not a URI, ` +
            'so it has no clearly defined meaning in the terminology ecosystem',
          severityOverride: 'information',
        }));
      }
    }

    if (!uri) continue;
    if (seenUris.has(uri)) {
      issues.push(createValidationIssue({
        code: 'business-rule-cs-property-duplicate-uri', path, resourceType: 'CodeSystem',
        customMessage: `A property is already defined with the URI '${uri}'`, severityOverride: 'error',
      }));
      continue;
    }
    seenUris.add(uri);

    if (!uri.startsWith(HL7_CONCEPT_PROPERTY_NAMESPACE)) continue;
    const suffix = uri.slice(HL7_CONCEPT_PROPERTY_NAMESPACE.length);
    if (!HL7_KNOWN_CONCEPT_PROPERTIES.has(suffix)) {
      if (fhirVersion !== 'R4') {
        issues.push(createValidationIssue({
          code: 'tx-codesystem-property-uri-unresolvable',
          path,
          resourceType: 'CodeSystem',
          customMessage:
            `The uri '${uri}' for the property '${code ?? suffix}' implies ` +
            'a property exists in the referenced HL7 CodeSystem, but none was found',
          severityOverride: 'warning',
        }));
      }
      issues.push(createValidationIssue({
        code: 'business-rule-cs-unknown-hl7-property',
        path,
        resourceType: 'CodeSystem',
        customMessage:
          `Unknown CodeSystem Property '${uri}'. ` +
          'If you are creating your own property, do not create it in the HL7 namespace',
        severityOverride: 'error',
      }));
      continue;
    }

    if (code && code !== suffix) {
      issues.push(createValidationIssue({
        code: 'business-rule-cs-property-uri-code',
        path,
        resourceType: 'CodeSystem',
        customMessage:
          `The URI '${uri}' is normally assigned the code '${suffix}'. ` +
          `Using the code '${code}' will usually create confusion in ValueSet filters etc`,
        severityOverride: 'error',
      }));
    }
    const expectedType = HL7_STANDARD_PROPERTY_TYPES[suffix];
    if (propType && expectedType && propType !== expectedType) {
      issues.push(createValidationIssue({
        code: 'business-rule-cs-property-type',
        path,
        resourceType: 'CodeSystem',
        customMessage: `Wrong type '${propType}': The URI '${uri}' identifies a property that has the type '${expectedType}'`,
        severityOverride: 'error',
      }));
    }
  }
  return declaredByCode;
}

function validateConceptDesignationsAndProperties(
  codeSystem: FhirRecord,
  conceptNodes: ConceptNode[],
  declaredByCode: Map<string, { type?: string; uri?: string }>,
  issues: ValidationIssue[],
): void {
  const baseLang = getString(codeSystem.language);
  const allCodes = new Set(conceptNodes.map(n => getString(n.concept.code)).filter((c): c is string => Boolean(c)));
  const isComplete = codeSystem.content === 'complete';

  for (const node of conceptNodes) {
    const designations = Array.isArray(node.concept.designation) ? node.concept.designation : [];
    const baseDisplay = getString(node.concept.display) ?? '';
    const seenNoUseByLang = new Map<string, string>();
    for (let di = 0; di < designations.length; di++) {
      const des = toRecord(designations[di]);
      if (!des || des.use !== undefined) continue;
      const desLang = getString(des.language) ?? baseLang;
      const langKey = (desLang ?? '').toLowerCase();
      if (baseLang && desLang && langKey === baseLang.toLowerCase()) {
        issues.push(createValidationIssue({
          code: 'business-rule-cs-designation-use',
          path: `${node.path}.designation[${di}]`,
          resourceType: 'CodeSystem',
          customMessage:
            `The designation '${getString(des.value) ?? ''}' has no use and is in the same language ` +
            `('${desLang}'), so is not differentiated from the base display ('${baseDisplay}')`,
          severityOverride: 'warning',
        }));
      } else {
        const priorValue = seenNoUseByLang.get(langKey);
        if (priorValue !== undefined) {
          const langLabel = desLang ? ` ('${desLang}')` : '';
          issues.push(createValidationIssue({
            code: 'business-rule-cs-designation-use',
            path: `${node.path}.designation[${di}]`,
            resourceType: 'CodeSystem',
            customMessage:
              `The designation '${getString(des.value) ?? ''}' has no use and is in the same language` +
              `${langLabel} as another designation ('${priorValue}')`,
            severityOverride: 'warning',
          }));
        } else {
          seenNoUseByLang.set(langKey, getString(des.value) ?? '');
        }
      }
    }

    const props = Array.isArray(node.concept.property) ? node.concept.property : [];
    for (let pi = 0; pi < props.length; pi++) {
      const prop = toRecord(props[pi]);
      if (!prop) continue;
      const propCode = getString(prop.code);
      const propPath = `${node.path}.property[${pi}]`;
      const declared = propCode ? declaredByCode.get(propCode) : undefined;
      if (propCode && !declared) {
        issues.push(createValidationIssue({
          code: 'business-rule-cs-concept-property-definition',
          path: propPath,
          resourceType: 'CodeSystem',
          customMessage:
            `The property '${propCode}' has no definition in CodeSystem.property. ` +
            "Many terminology tools won't know what to do with it",
          severityOverride: 'warning',
        }));
      }

      const valueField = PROPERTY_VALUE_FIELDS.find(([field]) => prop[field] !== undefined);
      const actualType = valueField?.[1];
      const rawValue = valueField ? prop[valueField[0]] : undefined;
      if (declared?.type && actualType && actualType !== declared.type) {
        issues.push(createValidationIssue({
          code: 'business-rule-cs-concept-property-type',
          path: propPath,
          resourceType: 'CodeSystem',
          customMessage:
            `The property '${propCode}' has the invalid type '${actualType}', ` +
            `when it is defined to have the type '${declared.type}'`,
          severityOverride: 'error',
        }));
      }

      if (propCode === 'synonym' || declared?.uri === `${HL7_CONCEPT_PROPERTY_NAMESPACE}synonym`) {
        const synCode = rawValue !== undefined && rawValue !== null ? String(rawValue) : undefined;
        if (synCode && isComplete && !allCodes.has(synCode)) {
          issues.push(createValidationIssue({
            code: 'business-rule-cs-synonym-code',
            path: propPath,
            resourceType: 'CodeSystem',
            customMessage: `The synonym '${synCode}' is not also defined in the code system`,
            severityOverride: 'warning',
          }));
        }
      }
    }
  }
}

function toRecord(value: unknown): FhirRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as FhirRecord
    : undefined;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
