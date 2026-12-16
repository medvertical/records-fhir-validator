import type { ValidationIssue } from '@records-fhir/validation-types';
import type { ElementDefinition, StructureDefinition } from '../core/structure-definition-types.js';
import { createValidationIssue } from '../issues/index.js';

const NARRATIVE_LANGUAGE_CONTROL_EXT =
  'http://hl7.org/fhir/StructureDefinition/narrative-language-control';
const NARRATIVE_SOURCE_CONTROL_EXT =
  'http://hl7.org/fhir/StructureDefinition/narrative-source-control';
const VALID_SOURCE_CLASSES = new Set(['boilerplate', 'generated', 'original']);

interface DivStackFrame {
  tagName: string;
  hasSourceClass: boolean;
}

interface NarrativeDivInspection {
  langSections: string[];
  hasUnsectionedContent: boolean;
  unclassedTextNodes: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readAttr(attrs: string, name: string): string | undefined {
  const escaped = name.replace(/:/g, '\\:');
  const re = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = attrs.match(re);
  const val = match ? (match[1] ?? match[2] ?? '').trim() : '';
  return val.length > 0 ? val : undefined;
}

function hasValidSourceClass(attrs: string): boolean {
  const cls = readAttr(attrs, 'class');
  if (!cls) return false;
  return cls.split(/\s+/).some(token => VALID_SOURCE_CLASSES.has(token.toLowerCase()));
}

function extractExtensionCode(extensions: unknown, url: string): string | undefined {
  if (!Array.isArray(extensions)) return undefined;
  for (const ext of extensions) {
    if (!isRecord(ext) || ext.url !== url) continue;
    const code = typeof ext.valueCode === 'string'
      ? ext.valueCode
      : (typeof ext.valueString === 'string' ? ext.valueString : undefined);
    if (code && code.trim().length > 0) return code.trim();
  }
  return undefined;
}

function findNarrativeTextElement(
  structureDef: StructureDefinition,
  resourceType: string,
): ElementDefinition | undefined {
  const path = `${resourceType}.text`;
  return structureDef.snapshot?.element?.find(el => el.path === path)
    ?? structureDef.differential?.element?.find(el => el.path === path);
}

function inspectNarrativeRootDiv(rawDiv: string): NarrativeDivInspection {
  const sanitized = rawDiv
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  const rootOpen = sanitized.match(/<div\b[^>]*>/i);
  if (!rootOpen || rootOpen.index === undefined) {
    return { langSections: [], hasUnsectionedContent: false, unclassedTextNodes: [] };
  }

  let cursor = rootOpen.index + rootOpen[0].length;
  const stack: DivStackFrame[] = [];
  const langSections: string[] = [];
  const unclassedTextNodes: string[] = [];
  let hasUnsectionedContent = false;
  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9:_-]*)([^<>]*?)(\/?)>/g;
  tagRe.lastIndex = cursor;

  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(sanitized)) !== null) {
    if (match.index > cursor) {
      const text = sanitized.slice(cursor, match.index).trim();
      if (text.length > 0) {
        if (stack.length === 0) hasUnsectionedContent = true;
        const inheritedSource = stack.length > 0 && stack[stack.length - 1].hasSourceClass;
        if (!inheritedSource) unclassedTextNodes.push(text.slice(0, 60));
      }
    }
    cursor = match.index + match[0].length;

    const isClose = match[1] === '/';
    const tagName = match[2].toLowerCase();
    const attrs = match[3] ?? '';
    const isSelfClose = match[4] === '/';

    if (isClose) {
      if (tagName === 'div' && stack.length === 0) break;
      const idx = stack.map(f => f.tagName).lastIndexOf(tagName);
      if (idx >= 0) stack.splice(idx);
      continue;
    }

    const tagLang = readAttr(attrs, 'xml:lang') ?? readAttr(attrs, 'lang');
    const parentHasSource = stack.length > 0 && stack[stack.length - 1].hasSourceClass;
    const tagHasSourceClass = parentHasSource || hasValidSourceClass(attrs);

    if (stack.length === 0) {
      if (tagLang) langSections.push(tagLang);
      else hasUnsectionedContent = true;
    }
    if (!isSelfClose) {
      stack.push({ tagName, hasSourceClass: tagHasSourceClass });
    }
  }

  return { langSections, hasUnsectionedContent, unclassedTextNodes };
}

export function validateNarrativeMixedLanguageSections(
  div: string,
  divPath: string,
  resourceType: string,
): ValidationIssue[] {
  const { langSections, hasUnsectionedContent } = inspectNarrativeRootDiv(div);
  if (langSections.length === 0 || !hasUnsectionedContent) return [];
  const langs = [...new Set(langSections)].sort().join(', ');
  return [createValidationIssue({
    code: 'narrative-mixed-language-sections',
    path: divPath,
    resourceType,
    customMessage: `The xhtml has some language sections (${langs}), and also has content that is not in a language section`,
    severityOverride: 'warning',
  })];
}

export function validateNarrativeProfileControls(
  resource: Record<string, unknown>,
  structureDef: StructureDefinition,
  resourceType: string,
): ValidationIssue[] {
  if (!isRecord(resource.text) || typeof resource.text.div !== 'string' || resource.text.div.length === 0) {
    return [];
  }
  const textEl = findNarrativeTextElement(structureDef, resourceType);
  const languageControl = extractExtensionCode(textEl?.extension, NARRATIVE_LANGUAGE_CONTROL_EXT);
  const sourceControl = extractExtensionCode(textEl?.extension, NARRATIVE_SOURCE_CONTROL_EXT);
  if (!languageControl && !sourceControl) return [];

  const { langSections, unclassedTextNodes } = inspectNarrativeRootDiv(resource.text.div);
  const textPath = `${resourceType}.text`;
  const profileUrl = structureDef.url ?? '';
  const uniqueLangs = [...new Set(langSections)].sort();
  const lowerLangs = new Set(langSections.map(l => l.toLowerCase()));
  const issues: ValidationIssue[] = [];

  if (languageControl === '_yes') {
    if (langSections.length === 0) {
      issues.push(createValidationIssue({
        code: 'narrative-language-sections-required',
        path: textPath,
        resourceType,
        profile: profileUrl,
        customMessage:
          `The xhtml has no language sections, but language sections are required in this context ` +
          `by the profile StructureDefinition[${profileUrl}]`,
        severityOverride: 'error',
      }));
    }
  } else if (languageControl === '_no') {
    if (langSections.length > 0) {
      issues.push(createValidationIssue({
        code: 'narrative-language-sections-prohibited',
        path: textPath,
        resourceType,
        profile: profileUrl,
        customMessage:
          `The xhtml has some language sections (${uniqueLangs.join(', ')}), but language sections ` +
          `are prohibited in this context by the profile StructureDefinition[${profileUrl}]`,
        severityOverride: 'error',
      }));
    }
  } else if (languageControl === '_resource') {
    const resLang = typeof resource.language === 'string' && resource.language.length > 0 ? resource.language : undefined;
    if (resLang && !lowerLangs.has(resLang.toLowerCase())) {
      issues.push(createValidationIssue({
        code: 'narrative-language-section-missing',
        path: textPath,
        resourceType,
        profile: profileUrl,
        customMessage:
          `The profile StructureDefinition[${profileUrl}] requires a section in the narrative ` +
          `for the resource language (${resLang})`,
        severityOverride: 'error',
      }));
    }
  } else if (languageControl && !lowerLangs.has(languageControl.toLowerCase())) {
    issues.push(createValidationIssue({
      code: 'narrative-language-section-missing',
      path: textPath,
      resourceType,
      profile: profileUrl,
      customMessage:
        `The profile StructureDefinition[${profileUrl}] requires a section in the narrative ` +
        `for the language (${languageControl})`,
      severityOverride: 'error',
    }));
  }

  if (sourceControl) {
    unclassedTextNodes.forEach((snippet, occurrenceIndex) => {
      issues.push(createValidationIssue({
        code: 'narrative-source-class-missing',
        path: textPath,
        resourceType,
        profile: profileUrl,
        customMessage:
          `The xhtml node at '${snippet}' does not have a class attribute to indicate its source ` +
          '(boilerplate, generated, or original) and this is required by the profile',
        details: { occurrenceIndex, snippet },
        severityOverride: 'error',
      }));
    });
  }

  return issues;
}
