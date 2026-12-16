import type { ValidationIssue } from '@records-fhir/validation-types';
import { checkExtensionExt1, checkPeriodPer1 } from './complex-type-invariants.js';
import { checkRangeBounds, isRangeBoundType } from './range-bound-invariants.js';
import { checkAttachmentHasContent } from './attachment-validator.js';
import { checkUriIdentifierValue } from './identifier-uri-value-rule.js';

export function validateCoreTypeInvariants(
    value: object,
    typeCode: string,
    basePath: string,
    fhirVersion: 'R4' | 'R5' | 'R6',
): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    if (typeCode === 'Extension') {
        const ext1Issue = checkExtensionExt1(value, basePath);
        if (ext1Issue) issues.push(ext1Issue);
    }
    // The resource walker finds attachments by name and shape; here the type is known.
    if (typeCode === 'Attachment') {
        const noContentIssue = checkAttachmentHasContent(value as Record<string, unknown>, basePath);
        if (noContentIssue) issues.push(noContentIssue);
    }
    if (typeCode === 'Identifier') {
        const uriValueIssue = checkUriIdentifierValue(value as Record<string, unknown>, basePath);
        if (uriValueIssue) issues.push(uriValueIssue);
    }
    if (typeCode === 'Period') {
        const per1Issue = checkPeriodPer1(value, basePath);
        if (per1Issue) issues.push(per1Issue);
    }
    if (isRangeBoundType(typeCode)) {
        const boundsIssue = checkRangeBounds(value, basePath, typeCode, fhirVersion);
        if (boundsIssue) issues.push(boundsIssue);
    }
    return issues;
}
