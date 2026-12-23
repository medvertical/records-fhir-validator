import type { CliOptions, CliSummary, CliValidationIssue, FileResult } from './cli-worker-pool.js';
import { mapToHl7IssueType, RECORDS_CODE_SYSTEM } from './core/operation-outcome-issue-mapping.js';

export function severityOf(issue: CliValidationIssue): string {
  return typeof issue.severity === 'string' ? issue.severity : 'information';
}

export function issuePath(issue: CliValidationIssue): string {
  return typeof issue.path === 'string' && issue.path.length > 0 ? issue.path : '<resource>';
}

export function issueMessage(issue: CliValidationIssue): string {
  return typeof issue.message === 'string' && issue.message.length > 0
    ? issue.message
    : String(issue.code || 'validation issue');
}

export function renderCliOutput(
  summary: CliSummary,
  results: FileResult[],
  options: Pick<CliOptions, 'format' | 'summaryOnly'>,
): string {
  if (options.format === 'sarif') {
    return renderSarifOutput(results);
  }
  if (options.format === 'operation-outcome') {
    return renderOperationOutcomeOutput(results);
  }
  if (options.format === 'json') {
    return JSON.stringify({
      summary,
      ...(options.summaryOnly ? {} : { results }),
    }, null, 2);
  }

  const lines: string[] = [];
  if (!options.summaryOnly) {
    for (const result of results) {
      if (result.error) {
        lines.push(`ERROR ${result.file}: ${result.error}`);
        continue;
      }
      for (const issue of result.issues) {
        const fileWithLoc = issue.sourceLocation
          ? `${result.file}:${issue.sourceLocation.line}:${issue.sourceLocation.column}`
          : result.file;
        lines.push(
          `${severityOf(issue).toUpperCase()} ${fileWithLoc} ${issuePath(issue)} ${issue.code || 'issue'}: ${issueMessage(issue)}`,
        );
      }
    }
  }
  lines.push(`Validated ${summary.files} file(s): ${summary.errors} error(s), ${summary.warnings} warning(s), ${summary.issues} issue(s).`);
  return lines.join('\n');
}


type SarifLevel = 'error' | 'warning' | 'note';

function toSarifLevel(severity: string): SarifLevel {
  if (severity === 'error' || severity === 'fatal') return 'error';
  if (severity === 'warning') return 'warning';
  return 'note';
}

function stripRecordFragment(file: string): string {
  return file.replace(/#\d+$/, '');
}

function normalizeArtifactUri(file: string): string {
  return stripRecordFragment(file).replace(/\\/g, '/');
}

function toRuleId(issue: CliValidationIssue): string {
  return typeof issue.code === 'string' && issue.code.length > 0 ? issue.code : 'fhir-validation-issue';
}

/**
 * Render validation results as a SARIF 2.1.0 document suitable for GitHub Code
 * Scanning (`github/codeql-action/upload-sarif`), GitLab, and VS Code SARIF Viewer.
 */
export function renderSarifOutput(results: FileResult[], validatorVersion = '0.14.0'): string {
  const rulesById = new Map<string, { id: string; shortDescription: { text: string } }>();
  const sarifResults: Array<Record<string, unknown>> = [];

  for (const fileResult of results) {
    const uri = normalizeArtifactUri(fileResult.file);
    if (fileResult.error) {
      const ruleId = 'fhir-input-error';
      if (!rulesById.has(ruleId)) {
        rulesById.set(ruleId, { id: ruleId, shortDescription: { text: 'FHIR input parse or execution error' } });
      }
      sarifResults.push({
        ruleId,
        level: 'error',
        message: { text: fileResult.error },
        locations: [{ physicalLocation: { artifactLocation: { uri } } }],
      });
      continue;
    }

    for (const issue of fileResult.issues) {
      const ruleId = toRuleId(issue);
      const path = issuePath(issue);
      const message = issueMessage(issue);
      if (!rulesById.has(ruleId)) {
        rulesById.set(ruleId, { id: ruleId, shortDescription: { text: ruleId } });
      }

      const region = issue.sourceLocation
        ? {
          startLine: issue.sourceLocation.line,
          startColumn: issue.sourceLocation.column,
          ...(issue.sourceLocation.endLine !== undefined ? { endLine: issue.sourceLocation.endLine } : {}),
          ...(issue.sourceLocation.endColumn !== undefined ? { endColumn: issue.sourceLocation.endColumn } : {}),
        }
        : undefined;

      sarifResults.push({
        ruleId,
        level: toSarifLevel(severityOf(issue)),
        message: { text: `${path}: ${message}` },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri },
              ...(region ? { region } : {}),
            },
          },
        ],
        properties: {
          fhirPath: path,
          ...(fileResult.resourceType ? { resourceType: fileResult.resourceType } : {}),
          ...(fileResult.profileUrl ? { profileUrl: fileResult.profileUrl } : {}),
        },
      });
    }
  }

  return JSON.stringify(
    {
      $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: '@records-fhir/validator',
              version: validatorVersion,
              informationUri: 'https://github.com/medvertical/records-fhir-validator',
              rules: [...rulesById.values()],
            },
          },
          results: sarifResults,
        },
      ],
    },
    null,
    2,
  );
}

function toFhirOutcomeSeverity(severity: string): 'fatal' | 'error' | 'warning' | 'information' {
  if (severity === 'fatal') return 'fatal';
  if (severity === 'error') return 'error';
  if (severity === 'warning') return 'warning';
  return 'information';
}

function buildOperationOutcome(fileResult: FileResult): Record<string, unknown> {
  if (fileResult.error) {
    return {
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'fatal',
          code: 'structure',
          diagnostics: fileResult.error,
          location: [fileResult.file],
        },
      ],
    };
  }

  if (fileResult.issues.length === 0) {
    return {
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'information',
          code: 'informational',
          diagnostics: 'No validation issues detected.',
        },
      ],
    };
  }

  return {
    resourceType: 'OperationOutcome',
    issue: fileResult.issues.map(issue => {
      const path = issuePath(issue);
      const loc = issue.sourceLocation
        ? `${fileResult.file}:${issue.sourceLocation.line}:${issue.sourceLocation.column}`
        : fileResult.file;
      const rawCode = typeof issue.code === 'string' && issue.code.length > 0 ? issue.code : undefined;
      return {
        severity: toFhirOutcomeSeverity(severityOf(issue)),
        code: rawCode ? mapToHl7IssueType(rawCode) : 'invalid',
        ...(rawCode ? { details: { coding: [{ system: RECORDS_CODE_SYSTEM, code: rawCode }] } } : {}),
        diagnostics: issueMessage(issue),
        ...(path !== '<resource>' ? { expression: [path] } : {}),
        location: [loc],
      };
    }),
  };
}

/**
 * Render validation results as a standard FHIR OperationOutcome (single result)
 * or a FHIR collection Bundle of OperationOutcomes (multiple results).
 */
export function renderOperationOutcomeOutput(results: FileResult[]): string {
  if (results.length === 1) {
    return JSON.stringify(buildOperationOutcome(results[0]), null, 2);
  }
  return JSON.stringify(
    {
      resourceType: 'Bundle',
      type: 'collection',
      entry: results.map(result => ({
        resource: buildOperationOutcome(result),
      })),
    },
    null,
    2,
  );
}
