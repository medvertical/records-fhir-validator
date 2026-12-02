import { AsyncLocalStorage } from 'node:async_hooks';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { normalizeResourceType } from '../issues/resource-type-normalizer.js';

export interface MarkdownValidationPolicy {
  /** When false (HL7 `-no-html-in-markdown`), embedded HTML tags emit errors instead of warnings. */
  allowHtml?: boolean;
}

const activeMarkdownPolicy = new AsyncLocalStorage<MarkdownValidationPolicy>();

/** Run a synchronous or asynchronous validation callback under an explicit markdown policy. */
export function withMarkdownValidationPolicy<T>(
  policy: MarkdownValidationPolicy,
  callback: () => T,
): T {
  return activeMarkdownPolicy.run(policy, callback);
}

/**
 * HL7 FHIR-38714: detect unescaped HTML-like tags in FHIR markdown primitives,
 * ignoring inline code spans and fenced code blocks.
 */
export function createMarkdownEmbeddedHtmlIssue(
  value: string,
  path: string,
  profileUrl?: string,
): ValidationIssue | null {
  const withoutCode = value.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '').replace(/`[^`\n]+`/g, '');
  const match = withoutCode.match(/<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/][^>\n\r]*)?>/);
  if (!match) return null;
  const allowHtml = activeMarkdownPolicy.getStore()?.allowHtml ?? true;
  return createValidationIssue({
    code: 'markdown-embedded-html',
    path,
    resourceType: normalizeResourceType('Unknown', path),
    profile: profileUrl,
    customMessage:
      `The markdown contains content that appears to be an embedded HTML tag starting at '${match[0].slice(0, 2)}'. `
      + 'This will (or SHOULD) be escaped by the presentation layer. The content should be checked to confirm that this is the desired behaviour',
    severityOverride: allowHtml ? 'warning' : 'error',
  });
}
