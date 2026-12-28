import { renderDeltaReportText } from './cli-release-options.js';
import type { CliOptions, CliRunResult, CliSummary, CliValidationIssue, FileResult } from './cli-worker-pool.js';
import { mapToHl7IssueType, RECORDS_CODE_SYSTEM } from './core/operation-outcome-issue-mapping.js';
import type { ValidationDeltaReport } from './core/upgrade-delta-engine.js';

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
  options: Pick<CliOptions, 'format' | 'summaryOnly'>
    & Partial<Pick<
      CliOptions,
      'failOn' | 'validatorVersion' | 'resolvedPackages' | 'actor' | 'includeTxLog' | 'mustSupport' | 'includeFixHints' | 'atDate'
    >>,
  extras?: Pick<CliRunResult, 'actorObligations' | 'txLog' | 'mustSupport' | 'remediationHints' | 'cutoverDate' | 'deltaReport'>,
): string {
  if (options.format === 'sarif') {
    return renderSarifOutput(results);
  }
  if (options.format === 'operation-outcome') {
    return renderOperationOutcomeOutput(results);
  }
  if (options.format === 'junit') {
    return renderJunitOutput(results, {
      failOn: options.failOn ?? 'error',
      summaryOnly: options.summaryOnly,
    });
  }
  if (options.format === 'json') {
    const includeProvenance = !options.summaryOnly
      ? (options.validatorVersion !== undefined || options.resolvedPackages !== undefined)
      : Boolean(options.resolvedPackages && options.resolvedPackages.length > 0);
    const effectiveCutoverDate = extras?.cutoverDate ?? options.atDate;
    return JSON.stringify({
      summary,
      ...(options.summaryOnly ? {} : { results }),
      ...(includeProvenance && options.validatorVersion !== undefined ? { validatorVersion: options.validatorVersion } : {}),
      ...(includeProvenance && options.resolvedPackages !== undefined ? { resolvedPackages: options.resolvedPackages } : {}),
      ...(options.actor && extras?.actorObligations ? { actorObligations: extras.actorObligations } : {}),
      ...(options.includeTxLog && extras?.txLog ? { txLog: extras.txLog } : {}),
      ...(options.mustSupport && extras?.mustSupport ? { mustSupport: extras.mustSupport } : {}),
      ...(options.includeFixHints && extras?.remediationHints ? { remediationHints: extras.remediationHints } : {}),
      ...(effectiveCutoverDate ? { cutoverDate: effectiveCutoverDate } : {}),
      ...(extras?.deltaReport ? { deltaReport: extras.deltaReport } : {}),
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
  if (extras?.deltaReport) {
    lines.push(renderDeltaReportText(extras.deltaReport, 'Delta vs baseline'));
  }
  return lines.join('\n');
}

export function renderCliCompareIgOutput(
  deltaReport: ValidationDeltaReport,
  format: CliOptions['format'],
): string {
  if (format === 'json') {
    return JSON.stringify(deltaReport, null, 2);
  }
  return renderDeltaReportText(
    deltaReport,
    `IG upgrade delta (${deltaReport.baselineMeta.label ?? 'baseline'} -> ${deltaReport.candidateMeta.label ?? 'candidate'})`,
  );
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

function stripIllegalXmlControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code === 0x09
      || code === 0x0a
      || code === 0x0d
      || (code >= 0x20 && code !== 0x7f)
    ) {
      out += value[i];
    }
  }
  return out;
}

function escapeXml(value: string): string {
  return stripIllegalXmlControlChars(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function isFailingIssueForThreshold(severity: string, failOn: CliOptions['failOn']): boolean {
  if (failOn === 'none') return false;
  if (severity === 'error' || severity === 'fatal') return true;
  return failOn === 'warning' && severity === 'warning';
}

function formatJunitIssueLine(file: string, issue: CliValidationIssue): string {
  const fileWithLoc = issue.sourceLocation
    ? `${file}:${issue.sourceLocation.line}:${issue.sourceLocation.column}`
    : file;
  return `[${severityOf(issue).toUpperCase()}] ${fileWithLoc} ${issuePath(issue)} ${toRuleId(issue)}: ${issueMessage(issue)}`;
}

/**
 * Render validation results as JUnit XML (`<testsuites><testsuite><testcase>`).
 * Failure elements match the CLI `--fail-on` threshold so CI JUnit reports align
 * with process exit codes while preserving issue codes, FHIR paths, and locations.
 */
export function renderJunitOutput(
  results: FileResult[],
  options: { failOn?: CliOptions['failOn']; summaryOnly?: boolean } = {},
): string {
  const failOn = options.failOn ?? 'error';
  const summaryOnly = options.summaryOnly ?? false;
  let failureCount = 0;
  const testcaseBlocks: string[] = [];

  for (const result of results) {
    const className = result.profileUrl || result.resourceType || 'fhir';
    const attrs = `classname="${escapeXml(className)}" name="${escapeXml(result.file)}"`;

    if (result.error) {
      if (failOn === 'none') {
        if (summaryOnly) {
          testcaseBlocks.push(`    <testcase ${attrs} />`);
        } else {
          testcaseBlocks.push(
            `    <testcase ${attrs}>\n`
            + `      <system-out>${escapeXml(`ERROR ${result.file}: ${result.error}`)}</system-out>\n`
            + `    </testcase>`,
          );
        }
      } else {
        failureCount++;
        const failureAttrs = `type="fhir-input-error" message="${escapeXml(result.error)}"`;
        if (summaryOnly) {
          testcaseBlocks.push(
            `    <testcase ${attrs}>\n`
            + `      <failure ${failureAttrs} />\n`
            + `    </testcase>`,
          );
        } else {
          testcaseBlocks.push(
            `    <testcase ${attrs}>\n`
            + `      <failure ${failureAttrs}>${escapeXml(`ERROR ${result.file}: ${result.error}`)}</failure>\n`
            + `    </testcase>`,
          );
        }
      }
      continue;
    }

    const failingIssues = result.issues.filter(issue => isFailingIssueForThreshold(severityOf(issue), failOn));
    const nonFailingIssues = result.issues.filter(issue => !isFailingIssueForThreshold(severityOf(issue), failOn));

    const children: string[] = [];
    if (failingIssues.length > 0) {
      failureCount++;
      const first = failingIssues[0];
      const firstCode = toRuleId(first);
      const summaryMessage = failingIssues.length === 1
        ? `${issuePath(first)}: ${issueMessage(first)}`
        : `${failingIssues.length} validation issue(s) (first: ${issuePath(first)} [${firstCode}]: ${issueMessage(first)})`;
      const failureAttrs = `type="${escapeXml(firstCode)}" message="${escapeXml(summaryMessage)}"`;
      if (summaryOnly) {
        children.push(`      <failure ${failureAttrs} />`);
      } else {
        const body = failingIssues.map(issue => formatJunitIssueLine(result.file, issue)).join('\n');
        children.push(`      <failure ${failureAttrs}>${escapeXml(body)}</failure>`);
      }
    }

    if (!summaryOnly && nonFailingIssues.length > 0) {
      const notes = nonFailingIssues.map(issue => formatJunitIssueLine(result.file, issue)).join('\n');
      children.push(`      <system-out>${escapeXml(notes)}</system-out>`);
    }

    if (children.length === 0) {
      testcaseBlocks.push(`    <testcase ${attrs} />`);
    } else {
      testcaseBlocks.push(`    <testcase ${attrs}>\n${children.join('\n')}\n    </testcase>`);
    }
  }

  const totalTests = results.length;
  const header = '<?xml version="1.0" encoding="UTF-8"?>';
  const openRoot = `<testsuites name="@records-fhir/validator" tests="${totalTests}" failures="${failureCount}" errors="0">`;
  const openSuite = `  <testsuite name="fhir-validation" tests="${totalTests}" failures="${failureCount}" errors="0">`;
  const body = testcaseBlocks.length > 0 ? `\n${testcaseBlocks.join('\n')}\n  ` : '';
  return `${header}\n${openRoot}\n${openSuite}${body}</testsuite>\n</testsuites>`;
}
