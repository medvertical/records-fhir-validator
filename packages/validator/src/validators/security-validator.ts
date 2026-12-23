import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { logger } from '../logger.js';
import { compileSafeRegex, MAX_SAFE_REGEX_INPUT_LENGTH } from '../utils/safe-regex.js';
import { createSafeValidationFailureMessage } from '../utils/sensitive-logging-metadata.js';
import type { PIILocale, SecurityValidationConfig } from './security-validation-types.js';

export function asSecurityRecord(
    value: unknown,
): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

export function getSecurityResourceType(
    resource: Record<string, unknown>,
): string {
    return typeof resource.resourceType === 'string' && resource.resourceType.length > 0
        ? resource.resourceType
        : 'Unknown';
}

const US_NARRATIVE_PATTERNS: DetectionRule[] = [
    rule('security-phi-ssn-detected', 'Potential SSN detected in narrative text', 'warning', [
        /\b\d{3}-\d{2}-\d{4}\b/,
        /\b\d{3}\s\d{2}\s\d{4}\b/,
        /\bSSN[:\s]*\d{9}\b/i,
    ]),
    rule('security-phi-phone-in-narrative', 'Phone number detected in narrative (consider if necessary)', 'info', [
        /\b\(\d{3}\)\s?\d{3}-\d{4}\b/,
        /\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/,
    ]),
    rule('security-phi-address-in-narrative', 'Street address pattern detected in narrative', 'info', [
        /\b\d+\s+[A-Za-z]+\s+(Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Court|Ct)\b/i,
    ]),
];

const DE_NARRATIVE_PATTERNS: DetectionRule[] = [
    rule('security-phi-kvnr-detected', 'Potential KVNR (Krankenversichertennummer) detected in narrative text', 'warning', kvnrPatterns()),
    rule('security-phi-steuerid-detected', 'Potential Steuer-ID (tax identification number) detected in narrative text', 'warning', steuerIdPatterns()),
    rule('security-phi-de-phone-in-narrative', 'German phone number detected in narrative', 'info', [
        /(?:^|[\s(])(\+49\s?\(?\d{2,4}\)?\s?[\d\s/-]{6,12})\b/,
        /\b0\d{2,4}[\s/-]\d{3,8}[\s/-]?\d{0,5}\b/,
    ]),
    rule('security-phi-de-address-in-narrative', 'German street address pattern detected in narrative', 'info', [
        /\b[A-ZÄÖÜ][a-zäöüß]+(?:straße|str\.|weg|gasse|platz|allee|ring|damm)\s+\d+/i,
    ]),
    rule('security-phi-iban-in-narrative', 'IBAN detected in narrative text', 'warning', ibanPatterns()),
];

const UNIVERSAL_NARRATIVE_PATTERNS: DetectionRule[] = [
    rule('security-phi-email-in-narrative', 'Email address detected in narrative (consider if necessary)', 'info', [
        /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
    ]),
    rule('security-phi-dob-in-narrative', 'Date of birth reference detected in narrative', 'info', [
        /\b(DOB|Date\s*of\s*Birth|Born)[:\s]*\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/i,
        /\bBirthdate[:\s]*\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/i,
    ]),
];

const US_IDENTIFIER_PATTERNS: DetectionRule[] = [
    rule('security-sensitive-ssn-identifier', 'SSN pattern detected in identifier value', 'warning', US_NARRATIVE_PATTERNS[0].patterns),
    rule('security-sensitive-cc-identifier', 'Credit card pattern detected in identifier (inappropriate for FHIR)', 'warning', [
        /\b4\d{3}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/,
        /\b5[1-5]\d{2}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/,
        /\b3[47]\d{2}[\s-]?\d{6}[\s-]?\d{5}\b/,
    ]),
];

const DE_IDENTIFIER_PATTERNS: DetectionRule[] = [
    rule('security-sensitive-kvnr-identifier', 'KVNR (Krankenversichertennummer) pattern detected in identifier value', 'warning', kvnrPatterns()),
    rule('security-sensitive-steuerid-identifier', 'Steuer-ID (tax identification number) detected in identifier value', 'warning', steuerIdPatterns()),
    rule('security-sensitive-iknr-identifier', 'IKNR (Institutionskennzeichen) detected in identifier value', 'warning', [
        /\bIKNR[:\s]*\d{9}\b/i,
        /\bIK[:\s]*\d{9}\b/i,
        /\bInstitutionskennzeichen[:\s]*\d{9}\b/i,
    ]),
    rule('security-sensitive-iban-identifier', 'IBAN detected in identifier value', 'warning', ibanPatterns()),
];

interface DetectionRule {
    code: string;
    message: string;
    severity: 'warning' | 'info';
    patterns: RegExp[];
}

export function detectPHIInNarrative(
    narrativeHtml: string,
    resourceType: string,
    locale: PIILocale,
): ValidationIssue[] {
    const plainText = narrativeHtml.replace(/<[^>]+>/g, ' ');
    const rules = [
        ...(checksUS(locale) ? US_NARRATIVE_PATTERNS : []),
        ...(checksDE(locale) ? DE_NARRATIVE_PATTERNS : []),
        ...UNIVERSAL_NARRATIVE_PATTERNS,
    ];
    return detectRules(plainText, `${resourceType}.text.div`, resourceType, rules);
}

export function detectSensitiveIdentifiers(
    resource: Record<string, unknown>,
    resourceType: string,
    locale: PIILocale,
): ValidationIssue[] {
    if (!Array.isArray(resource.identifier)) return [];
    const rules = [
        ...(checksUS(locale) ? US_IDENTIFIER_PATTERNS : []),
        ...(checksDE(locale) ? DE_IDENTIFIER_PATTERNS : []),
    ];
    return resource.identifier.flatMap((candidate, index) => {
        const value = asSecurityRecord(candidate)?.value;
        return typeof value === 'string' && value.length > 0
            ? detectRules(value, `${resourceType}.identifier[${index}].value`, resourceType, rules)
            : [];
    });
}

function detectRules(
    text: string,
    path: string,
    resourceType: string,
    rules: DetectionRule[],
): ValidationIssue[] {
    return rules
        .filter(candidate => candidate.patterns.some(pattern => pattern.test(text)))
        .map(candidate => createValidationIssue({
            code: candidate.code,
            path,
            resourceType,
            customMessage: candidate.message,
            severityOverride: candidate.severity,
        }));
}

function rule(
    code: string,
    message: string,
    severity: DetectionRule['severity'],
    patterns: RegExp[],
): DetectionRule {
    return { code, message, severity, patterns };
}

function kvnrPatterns(): RegExp[] {
    return [/\b[A-Z]\d{9}\b/, /\bKVNR[:\s]*[A-Z]\d{9}\b/i, /\bVersichertennummer[:\s]*[A-Z]\d{9}\b/i];
}

function steuerIdPatterns(): RegExp[] {
    return [/\bSteuer[-\s]?ID[:\s]*\d{11}\b/i, /\bIdNr[:\s]*\d{11}\b/i, /\bIdentifikationsnummer[:\s]*\d{11}\b/i];
}

function ibanPatterns(): RegExp[] {
    return [/\bDE\d{2}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{2}\b/, /\bIBAN[:\s]*[A-Z]{2}\d{2}\s?[\d\s]{10,30}\b/i];
}

function checksUS(locale: PIILocale): boolean {
    return locale === 'us' || locale === 'all';
}

function checksDE(locale: PIILocale): boolean {
    return locale === 'de' || locale === 'all';
}

export function validateSecurityLabels(
    resource: Record<string, unknown>,
    resourceType: string,
): ValidationIssue[] {
    const security = Array.isArray(asSecurityRecord(resource.meta)?.security)
        ? asSecurityRecord(resource.meta)?.security as unknown[]
        : [];
    if (security.length === 0) {
        return [createValidationIssue({
            code: 'security-missing-labels',
            path: `${resourceType}.meta.security`,
            resourceType,
            customMessage: 'Resource is missing security labels (required by policy)',
            severityOverride: 'warning',
        })];
    }

    const hasConfidentiality = security.some(
        label => asSecurityRecord(label)?.system === 'http://terminology.hl7.org/CodeSystem/v3-Confidentiality',
    );
    return hasConfidentiality ? [] : [createValidationIssue({
        code: 'security-missing-confidentiality',
        path: `${resourceType}.meta.security`,
        resourceType,
        customMessage: 'Resource is missing confidentiality classification',
        severityOverride: 'info',
    })];
}

export function validateAuditTrail(
    resource: Record<string, unknown>,
    resourceType: string,
): ValidationIssue[] {
    const meta = asSecurityRecord(resource.meta);
    const issues: ValidationIssue[] = [];
    if (typeof meta?.source !== 'string' || meta.source.length === 0) {
        issues.push(createValidationIssue({
            code: 'security-audit-missing-source',
            path: `${resourceType}.meta.source`,
            resourceType,
            customMessage: 'Resource is missing meta.source for audit trail',
            severityOverride: 'info',
        }));
    }
    if (typeof meta?.lastUpdated !== 'string' || meta.lastUpdated.length === 0) {
        issues.push(createValidationIssue({
            code: 'security-audit-missing-lastupdated',
            path: `${resourceType}.meta.lastUpdated`,
            resourceType,
            customMessage: 'Resource is missing meta.lastUpdated timestamp',
            severityOverride: 'info',
        }));
    }
    return issues;
}

export type { PHIDetectionResult, PIILocale, SecurityValidationConfig } from './security-validation-types.js';

const DEFAULT_SECURITY_CONFIG: SecurityValidationConfig = {
    detectPHI: true,
    detectSensitiveIdentifiers: true,
    requireSecurityLabels: false,
    validateAuditTrail: true,
    piiLocale: 'us',
};

export class SecurityValidator {
    private config: SecurityValidationConfig;

    constructor(config?: Partial<SecurityValidationConfig>) {
        this.config = { ...DEFAULT_SECURITY_CONFIG, ...config };
    }

    setConfig(config: Partial<SecurityValidationConfig>): void {
        this.config = { ...this.config, ...config };
    }

    validate(resource: unknown): ValidationIssue[] {
        const resourceRecord = asSecurityRecord(resource);
        if (!resourceRecord) return [];
        const resourceType = getSecurityResourceType(resourceRecord);
        const issues: ValidationIssue[] = [];
        logger.debug(`[SecurityValidator] Validating ${resourceType} for security concerns`);

        const narrative = asSecurityRecord(resourceRecord.text);
        if (this.config.detectPHI && typeof narrative?.div === 'string') {
            this.runSubCheck(issues, resourceType, 'phi-detection', () => (
                detectPHIInNarrative(narrative.div as string, resourceType, this.config.piiLocale)
            ));
        }
        if (this.config.detectSensitiveIdentifiers) {
            this.runSubCheck(issues, resourceType, 'sensitive-identifier-detection', () => (
                detectSensitiveIdentifiers(resourceRecord, resourceType, this.config.piiLocale)
            ));
        }
        if (this.config.requireSecurityLabels) {
            this.runSubCheck(issues, resourceType, 'security-label-compliance', () => (
                validateSecurityLabels(resourceRecord, resourceType)
            ));
        }
        if (this.config.validateAuditTrail) {
            this.runSubCheck(issues, resourceType, 'audit-trail', () => (
                validateAuditTrail(resourceRecord, resourceType)
            ));
        }
        if (this.config.customPatterns?.length) {
            this.runSubCheck(issues, resourceType, 'custom-pattern-detection', () => (
                this.detectCustomPatterns(resourceRecord, resourceType)
            ));
        }

        logger.debug(`[SecurityValidator] Found ${issues.length} security concerns`);
        return issues;
    }

    private runSubCheck(
        issues: ValidationIssue[],
        resourceType: string,
        checkName: string,
        run: () => ValidationIssue[],
    ): void {
        try {
            issues.push(...run());
        } catch {
            logger.error('[SecurityValidator] Security sub-check failed', { checkName, resourceType });
            const issue = createValidationIssue({
                code: 'security-validator-error',
                path: resourceType,
                resourceType,
                aspectOverride: 'metadata',
                severityOverride: 'error',
                customMessage: createSafeValidationFailureMessage(`Security sub-check "${checkName}"`),
                details: { checkName },
            });
            issues.push({
                ...issue,
                humanReadable: `The ${checkName} security check did not complete. Treat this resource as security-unverified and investigate the error.`,
                validationMethod: 'security-sub-check',
            });
        }
    }

    private detectCustomPatterns(
        resource: Record<string, unknown>,
        resourceType: string,
    ): ValidationIssue[] {
        const issues: ValidationIssue[] = [];
        const customPatterns = this.config.customPatterns || [];
        if (customPatterns.length === 0) return issues;
        const resourceJson = JSON.stringify(resource);
        const boundedJson = resourceJson.length > MAX_SAFE_REGEX_INPUT_LENGTH
            ? resourceJson.slice(0, MAX_SAFE_REGEX_INPUT_LENGTH)
            : resourceJson;
        for (const custom of customPatterns) {
            const compiled = compileSafeRegex(custom.pattern, 'i');
            if (!compiled) {
                logger.warn('[SecurityValidator] Invalid or unsafe custom security pattern');
                issues.push(createValidationIssue({
                    code: 'security-custom-pattern-invalid',
                    path: resourceType,
                    resourceType,
                    aspectOverride: 'metadata',
                    customMessage: `Custom security pattern "${custom.name}" is invalid or unsafe and was not evaluated`,
                    severityOverride: 'error',
                    details: { patternName: custom.name },
                }));
                continue;
            }
            if (!compiled.test(boundedJson)) continue;
            issues.push(createValidationIssue({
                code: `security-custom-${custom.name.toLowerCase().replace(/\s+/g, '-')}`,
                path: resourceType,
                resourceType,
                customMessage: `Custom pattern detected: ${custom.name}`,
                severityOverride: custom.severity,
            }));
        }
        return issues;
    }
}
