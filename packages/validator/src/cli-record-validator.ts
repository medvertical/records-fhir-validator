import type { AdvisorRule, ValidationIssue } from '@records-fhir/validation-types';
import { applyAdvisorRules } from './advisor/advisor-rules.js';
import { severityOf } from './cli-renderer.js';
import type { CliOptions, CliValidationIssue, FileResult } from './cli-types.js';
import type { FhirResourceLike } from './cli-ndjson-stream.js';
import { inferCodeBasedProfiles } from './core/code-inferred-profiles.js';
import { getPrimaryDeclaredProfile } from './core/declared-profile-utils.js';
import type { recordsValidator } from './index.js';
import type { FhirInputDiagnostic } from './input/fhir-input-types.js';
import { getResourceRawFormat } from './input/raw-format.js';
import { attachSourceLocationsToIssues, type IssueSourceMap } from './input/issue-source-location.js';
import { profileCanonicalMetadata } from './utils/sensitive-logging-metadata.js';
import {
  applyValidationPackIssuePolicies,
  checkAcceptedEncoding,
} from './validation-pack/validation-pack-policy.js';
import {
  evaluateSupportedProfilePolicy,
  formatOutsideValidityMessage,
  resolveCandidateDependencyLists,
} from './validation-pack/validation-pack-routing.js';
import type { CompiledValidationPack } from './validation-pack/compiled-validation-pack-schema.js';
import { extractCompliesWithClaims, type ComplianceStatus } from './validators/complies-with-result.js';

export interface CliRecordExecutionContext {
  advisorRules?: AdvisorRule[];
  compiledPack?: CompiledValidationPack;
  packageViewDir?: string;
  /** True when `cli-pack-executor` already executed pack policy governance inside the engine. */
  packExecutorHandledPolicy?: boolean;
}

export type CliValidateRequest = typeof recordsValidator.validateRequest;

export interface RecordValidationOutcome {
  result: FileResult;
  errors: number;
  warnings: number;
  issues: number;
}

export async function validateResourceRecord(
  resource: FhirResourceLike,
  resultFile: string,
  options: CliOptions,
  validateRequest: CliValidateRequest,
  inputDiagnostics: FhirInputDiagnostic[],
  sourceMap?: IssueSourceMap,
  lineOffset = 0,
  executionContext?: CliRecordExecutionContext,
): Promise<RecordValidationOutcome> {
  // Naming the base StructureDefinition here is not the same as naming
  // nothing: the engine treats an explicit profile as the reader's
  // instruction and stops looking, so the base canonical silently
  // outranked the resource's own meta.profile and the profiles the
  // specification implies from its code. Only --profile-url is an
  // instruction; otherwise let the engine decide and report what it chose.
  const requestedProfileUrl = options.profileUrl;
  const profileUrl =
    requestedProfileUrl
    ?? getPrimaryDeclaredProfile(resource)
    ?? inferCodeBasedProfiles(resource)[0]
    ?? `http://hl7.org/fhir/StructureDefinition/${resource.resourceType}`;
  const claims = new Map(
    extractCompliesWithClaims(resource).map(canonical => [profileCanonicalMetadata(canonical).profileRef, canonical]),
  );
  const assessments = new Map<string, ComplianceStatus>();
  const complianceResult = () => claims.size ? {
    profileCompliance: [...claims.values()].map(claimedCanonical => ({
      claimedCanonical,
      status: assessments.get(claimedCanonical) ?? 'unknown' as const,
    })),
  } : {};

  try {
    const issues = await validateRequest({
      resource,
      ...(requestedProfileUrl ? { profileUrl: requestedProfileUrl } : {}),
      fhirVersion: options.fhirVersion,
    });
    const packPolicy = applyPackPolicyOnIssues({
      resource,
      profileUrl,
      options,
      executionContext,
      inputDiagnostics,
      issues,
      claims,
      assessments,
    });
    const governedIssues = packPolicy;
    const issueList = attachSourceLocationsToIssues(
      governedIssues,
      resource.resourceType,
      sourceMap,
      lineOffset,
    );
    let errorCount = 0;
    let warningCount = 0;
    for (const issue of issueList) {
      const severity = severityOf(issue);
      if (severity === 'error' || severity === 'fatal') errorCount++;
      else if (severity === 'warning') warningCount++;
    }
    return {
      result: {
        file: resultFile,
        resourceType: resource.resourceType,
        profileUrl,
        issues: issueList,
        ...complianceResult(),
      },
      errors: errorCount,
      warnings: warningCount,
      issues: issueList.length,
    };
  } catch (err) {
    return {
      result: {
        file: resultFile,
        resourceType: resource.resourceType,
        profileUrl,
        error: `Validator failed: ${err instanceof Error ? err.message : String(err)}`,
        issues: [],
        ...complianceResult(),
      },
      errors: 1,
      warnings: 0,
      issues: 0,
    };
  }
}

function applyPackPolicyOnIssues(params: {
  resource: FhirResourceLike;
  profileUrl: string;
  options: CliOptions;
  executionContext?: CliRecordExecutionContext;
  inputDiagnostics: FhirInputDiagnostic[];
  issues: unknown;
  claims: Map<string, string>;
  assessments: Map<string, ComplianceStatus>;
}): CliValidationIssue[] {
  const { resource, profileUrl, options, executionContext, inputDiagnostics, issues, claims, assessments } = params;
  const pack = executionContext?.compiledPack;
  const applyLocalPackPolicy = Boolean(pack && !executionContext?.packExecutorHandledPolicy);
  const packPolicyConfig = pack ? {
    packId: pack.id,
    packVersion: pack.version,
    fhirVersion: pack.fhirVersion,
    policy: pack.policy,
    supportedProfiles: pack.supportedProfiles,
    dependencyListTransforms: pack.dependencyLists.flatMap(dep => dep.messageTransforms),
  } : undefined;

  const encodingIssue = applyLocalPackPolicy
    ? checkAcceptedEncoding(getResourceRawFormat(resource), packPolicyConfig, resource.resourceType)
    : null;
  const packPolicyIssue = applyLocalPackPolicy
    ? evaluateSupportedProfilePolicy(resource, profileUrl, packPolicyConfig)
    : null;
  const dateResolution = applyLocalPackPolicy && pack && options.validationDate
    ? resolveCandidateDependencyLists(pack, resource, { validationDateOverride: options.validationDate })
    : null;
  const outsideValidityIssue = dateResolution?.status === 'outside-validity' && pack ? {
    severity: 'error',
    aspect: 'profile',
    code: 'validation-pack-outside-validity',
    path: `${resource.resourceType}.meta.profile`,
    message: formatOutsideValidityMessage(pack, dateResolution.businessDate),
  } : null;

  const xmlEmptyPaths = new Set(
    inputDiagnostics.filter(d => d.code === 'xml-element-empty' && d.path).map(d => d.path),
  );
  const filteredIssues = Array.isArray(issues) && xmlEmptyPaths.size > 0
    ? issues.filter(i => !(i.code === 'structural-empty-object' && i.path && xmlEmptyPaths.has(i.path)))
    : issues;
  const rawIssueList: CliValidationIssue[] = [
    ...(encodingIssue ? [encodingIssue as unknown as CliValidationIssue] : []),
    ...(packPolicyIssue ? [packPolicyIssue as unknown as CliValidationIssue] : []),
    ...(outsideValidityIssue ? [outsideValidityIssue as unknown as CliValidationIssue] : []),
    ...inputDiagnostics.map((diagnostic) => ({
      severity: 'error',
      code: diagnostic.code === 'xml-text-not-allowed'
        ? 'structural-xml-text-not-allowed'
        : diagnostic.code === 'xml-attribute-empty'
          ? 'structural-xml-attribute-empty'
          : diagnostic.code === 'xml-element-undefined'
            ? 'structural-unknown-element'
            : diagnostic.code === 'xml-element-out-of-order'
              ? 'structural-xml-element-out-of-order'
              : diagnostic.code === 'xml-element-empty'
                ? 'structural-xml-element-empty'
                : 'structural-xml-attribute-undefined',
      message: diagnostic.message,
      path: diagnostic.path,
      ...(diagnostic.location ? { sourceLocation: { line: diagnostic.location.line, column: diagnostic.location.column } } : {}),
    } as unknown as CliValidationIssue)),
    ...(Array.isArray(filteredIssues) ? filteredIssues.map(issue => {
      const details = issue.details;
      if (typeof details !== 'object' || details === null || !('complianceStatus' in details)
        || !('profileRef' in details) || typeof details.profileRef !== 'string') return issue;
      const claimedCanonical = claims.get(details.profileRef);
      if (!claimedCanonical) return issue;
      const status = details.complianceStatus;
      if (status === 'fail' || status === 'unresolved' || status === 'unknown' || status === 'pass') {
        assessments.set(claimedCanonical, status);
      }
      return { ...issue, claimedCanonical };
    }) : []),
  ];
  const packGovernedIssues: CliValidationIssue[] = applyLocalPackPolicy && packPolicyConfig
    ? applyValidationPackIssuePolicies(
      rawIssueList as unknown as ValidationIssue[],
      packPolicyConfig,
    ).resultIssues as unknown as CliValidationIssue[]
    : rawIssueList;
  return executionContext?.advisorRules?.length
    ? applyAdvisorRules(packGovernedIssues as unknown as ValidationIssue[], executionContext.advisorRules).resultIssues as unknown as CliValidationIssue[]
    : packGovernedIssues;
}
