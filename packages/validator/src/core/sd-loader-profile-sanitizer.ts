import { logger } from '../logger.js';
import { normalizeLegacySnapshotSliceChildren } from './legacy-snapshot-slice-identity.js';
import type { Constraint, ElementDefinition, StructureDefinition } from './structure-definition-types.js';
import { profileCanonicalMetadata } from '../utils/sensitive-logging-metadata.js';
import { transformedPreparedProfileDefinition } from './prepared-profile-definitions.js';

const VITAL_SIGNS_PROFILE = 'http://hl7.org/fhir/StructureDefinition/vitalsigns';
const R4_VITAL_SIGNS_UNITS_VALUESET = 'http://hl7.org/fhir/ValueSet/ucum-vitals-common|4.0.1';

/**
 * The reference validator's correction of vs-1 (StructureDefinitionHacker),
 * applied to the core vital signs profile and the profiles derived from it
 * directly. The published `($this as dateTime).toString().length() >= 8` is
 * empty for an `effectivePeriod`, so it would fail every vital sign measured
 * over a period.
 */
const VITAL_SIGNS_VS_1 = '$this is dateTime implies $this.toString().length() >= 10';

function isVitalSignsProfileFamily(sd: StructureDefinition): boolean {
  return sd.url === VITAL_SIGNS_PROFILE || sd.baseDefinition?.split('|')[0] === VITAL_SIGNS_PROFILE;
}

export function sanitizeProfile(sd: StructureDefinition): StructureDefinition {
  if (!sd || !sd.snapshot || !sd.snapshot.element) return sd;
  const original = sd;

  const elements = normalizeLegacySnapshotSliceChildren(sd.snapshot.element, sd.type);
  if (elements !== sd.snapshot.element) sd = { ...sd, snapshot: { ...sd.snapshot, element: elements } };

  const vitalSigns = isVitalSignsProfileFamily(sd);
  const snapshot = patchVitalSignsAndConstraints(elements, vitalSigns);
  const differential = patchVitalSignsAndConstraints(sd.differential?.element ?? [], vitalSigns);
  const patched = snapshot.patched || differential.patched;
  if (snapshot.elements !== elements) sd = { ...sd, snapshot: { ...sd.snapshot, element: snapshot.elements } };
  if (sd.differential?.element && differential.elements !== sd.differential.element)
    sd = { ...sd, differential: { ...sd.differential, element: differential.elements } };

  if (patched) {
    logger.debug(
      '[SDLoader] Patched constraints in profile',
      profileCanonicalMetadata(sd.url ?? ''),
    );
  }

  return transformedPreparedProfileDefinition(original, sd);
}

function patchedExpression(constraint: Constraint, vitalSigns: boolean): string | undefined {
  if (constraint.expression && constraint.key === 'pd-1'
    && constraint.expression.includes('telecom or endpoint') && !constraint.expression.includes('exists()')) {
    return 'telecom.exists() or endpoint.exists()';
  }
  return vitalSigns && constraint.key === 'vs-1' && constraint.expression !== VITAL_SIGNS_VS_1
    ? VITAL_SIGNS_VS_1 : undefined;
}

/**
 * R4.0.1 vital-signs profiles published `Observation.component.value[x]` with
 * a `required` binding to `ucum-vitals-common|4.0.1` even though the choice
 * type allows CodeableConcept and non-listed UCUM units (corrected in R5 by
 * slicing `valueQuantity`). The HL7 reference validator treats this R4.0.1
 * binding as `extensible` (warning) rather than `required` (error).
 */
function shouldRelaxR4VitalSignsUnitsBinding(element: ElementDefinition, vitalSigns: boolean): boolean {
  return vitalSigns
    && element.path === 'Observation.component.value[x]'
    && element.binding?.strength === 'required'
    && element.binding.valueSet === R4_VITAL_SIGNS_UNITS_VALUESET;
}

function patchVitalSignsAndConstraints(elements: ElementDefinition[], vitalSigns: boolean) {
  let result = elements;
  let patched = false;
  for (const [index, element] of elements.entries()) {
    let updatedElement = element;
    if (element.constraint) {
      let constraints = element.constraint;
      for (const [position, constraint] of element.constraint.entries()) {
        const expression = patchedExpression(constraint, vitalSigns);
        if (expression === undefined) continue;
        patched = true;
        if (Object.isFrozen(constraint)) {
          if (constraints === element.constraint) constraints = [...constraints];
          constraints[position] = { ...constraint, expression };
        } else constraint.expression = expression;
      }
      if (constraints !== element.constraint) {
        updatedElement = { ...updatedElement, constraint: constraints };
      }
    }
    if (shouldRelaxR4VitalSignsUnitsBinding(element, vitalSigns) && element.binding) {
      patched = true;
      if (Object.isFrozen(element.binding) || Object.isFrozen(updatedElement)) {
        updatedElement = { ...updatedElement, binding: { ...element.binding, strength: 'extensible' } };
      } else {
        element.binding.strength = 'extensible';
      }
    }
    if (updatedElement !== element) {
      if (result === elements) result = [...elements];
      result[index] = updatedElement;
    }
  }
  return { elements: result, patched };
}
