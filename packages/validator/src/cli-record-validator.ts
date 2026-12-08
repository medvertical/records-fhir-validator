import type { AdvisorRule, ValidationIssue } from '@records-fhir/validation-types';
import { applyAdvisorRules } from './advisor/advisor-rules.js';
import { severityOf } from './cli-renderer.js';
import type { CliOptions, CliValidationIssue, FileResult } from './cli-types.js';
import type { FhirResourceLike } from './cli-ndjson-stream.js';
import { inferCodeBasedProfiles } from './core/code-inferred-profiles.js';
import { getPrimaryDeclaredProfile } from './core/declared-profile-utils.js';
import type { recordsValidator } from './index.js';
import type { FhirInputDiagnostic } from './input/fhir-input-types.js';
import { attachSourceLocationsToIssues, type IssueSourceMap } from './input/issue-source-location.js';
import { profileCanonicalMetadata } from './utils/sensitive-logging-metadata.js';
import { evaluateSupportedProfilePolicy } from './validation-pack/validation-pack-routing.js';
import type { CompiledValidationPack } from './validation-pack/compiled-validation-pack-schema.js';
import { extractCompliesWithClaims, type ComplianceStatus } from './validators/complies-with-result.js';

export interface CliRecordExecutionContext {
  advisorRules?: AdvisorRule[];
  compiledPack?: CompiledValidationPack;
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
    const packPolicyIssue = executionContext?.compiledPack
      ? evaluateSupportedProfilePolicy(resource, profileUrl, {
        packId: executionContext.compiledPack.id,
        packVersion: executionContext.compiledPack.version,
        policy: executionContext.compiledPack.policy,
        supportedProfiles: executionContext.compiledPack.supportedProfiles,
      })
      : null;

    const rawIssueList: CliValidationIssue[] = [
      ...(packPolicyIssue ? [packPolicyIssue as unknown as CliValidationIssue] : []),
      ...inputDiagnostics.map((diagnostic) => ({
        severity: 'error',
        code: diagnostic.code === 'xml-text-not-allowed'
          ? 'structural-xml-text-not-allowed'
          : diagnostic.code === 'xml-attribute-empty'
            ? 'structural-xml-attribute-empty'
            : 'structural-xml-attribute-undefined',
        message: diagnostic.message,
        path: diagnostic.path,
        ...(diagnostic.location ? { sourceLocation: { line: diagnostic.location.line, column: diagnostic.location.column } } : {}),
      } as unknown as CliValidationIssue)),
      ...(Array.isArray(issues) ? issues.map(issue => {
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
    const governedIssues: CliValidationIssue[] = executionContext?.advisorRules?.length
      ? applyAdvisorRules(rawIssueList as unknown as ValidationIssue[], executionContext.advisorRules).resultIssues as unknown as CliValidationIssue[]
      : rawIssueList;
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
