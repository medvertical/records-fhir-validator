import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';

// The reference validator's lists (XhtmlValidator in 6.10.0): the HTML 4.0
// formatting elements narrative may use, without the deprecated ones (u, s,
// strike) and the change marks of section 9.4 (ins, del). XHTML names are
// case-sensitive.
const ALLOWED_ELEMENTS = new Set([
  'p', 'br', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'span', 'b', 'em', 'i', 'strong',
  'small', 'big', 'tt', 'dfn', 'q', 'var', 'abbr', 'acronym', 'cite', 'blockquote', 'hr', 'address', 'bdo',
  'kbd', 'sub', 'sup', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'pre', 'table', 'caption', 'colgroup', 'col',
  'thead', 'tr', 'tfoot', 'tbody', 'th', 'td', 'code', 'samp', 'img', 'map', 'area',
]);

const GLOBAL_ATTRIBUTES = new Set([
  'title', 'style', 'class', 'id', 'lang', 'xml:lang', 'dir', 'accesskey', 'tabindex',
  'span', 'width', 'align', 'valign', 'char', 'charoff', 'abbr', 'axis', 'headers', 'scope', 'rowspan', 'colspan',
  // Only a hint there, not a finding.
  'xml:space',
]);

const ELEMENT_ATTRIBUTES = new Set([
  'a.href', 'a.name', 'a.charset', 'a.type', 'a.hreflang', 'a.rel', 'a.rev', 'a.shape', 'a.coords',
  'img.src', 'img.border', 'img.alt', 'img.longdesc', 'img.height', 'img.width', 'img.usemap', 'img.ismap',
  'div.xmlns', 'blockquote.cite', 'q.cite', 'map.name',
  'area.shape', 'area.coords', 'area.href', 'area.nohref', 'area.alt',
  'table.summary', 'table.width', 'table.border', 'table.frame', 'table.rules', 'table.cellspacing',
  'table.cellpadding', 'pre.space', 'td.nowrap',
]);

const FORBIDDEN_PATTERNS = [/<(?:[a-zA-Z][a-zA-Z0-9._-]*:)?script(?:\s|\/|>)/i];

const ACTIVE_LINK_SCHEMES = new Set(['javascript', 'vbscript']);
const ALLOWED_HREF_SCHEMES = new Set(['http', 'https', 'ftp', 'mailto', 'tel']);
const ALLOWED_IMG_SRC_SCHEMES = new Set(['http', 'https', 'data']);

export interface ActiveNarrativeLinkFinding {
  scheme: string;
  url: string;
  index: number;
}

export interface DisallowedNarrativeLinkFinding extends ActiveNarrativeLinkFinding {
  kind: 'active-content' | 'invalid-scheme';
}

/**
 * Scan `<a href>` and `<img src>` attributes for active script schemes
 * (`javascript:`, `vbscript:`) and non-hyperlinkable schemes (such as `urn:`
 * on links), matching browser URL scheme normalization.
 */
export function findDisallowedNarrativeLinkSchemes(div: string): DisallowedNarrativeLinkFinding[] {
  const findings: DisallowedNarrativeLinkFinding[] = [];
  const tags = withoutCommentsAndCdata(div)
    .matchAll(/<(?:[a-zA-Z][a-zA-Z0-9]*:)?(a|area|img)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g);
  let index = 0;
  for (const [, tagName, attributeText] of tags) {
    const targetAttr = tagName === 'img' ? 'src' : 'href';
    for (const [attrName, raw] of parseTagAttributes(attributeText)) {
      if (attrName !== targetAttr || raw === undefined) continue;
      const url = decodeXhtmlEntities(raw);
      const normalized = [...url].filter(ch => ch.charCodeAt(0) > 0x20).join('');
      const scheme = normalized.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/)?.[1].toLowerCase();
      if (scheme !== undefined) {
        if (ACTIVE_LINK_SCHEMES.has(scheme)) {
          findings.push({ kind: 'active-content', scheme, url, index });
        } else {
          const allowed = tagName === 'img' ? ALLOWED_IMG_SRC_SCHEMES : ALLOWED_HREF_SCHEMES;
          if (!allowed.has(scheme)) {
            findings.push({ kind: 'invalid-scheme', scheme, url, index });
          }
        }
      }
      index += 1;
    }
  }
  return findings;
}

export function findActiveNarrativeLinks(div: string): ActiveNarrativeLinkFinding[] {
  return findDisallowedNarrativeLinkSchemes(div)
    .filter(finding => finding.kind === 'active-content')
    .map(({ scheme, url, index }) => ({ scheme, url, index }));
}

export function findXxeDeclarations(div: string): Array<'doctype' | 'entity'> {
  const scannable = withoutCommentsAndCdata(div);
  return [
    ...(/<!DOCTYPE\b/i.test(scannable) ? ['doctype' as const] : []),
    ...(/<!ENTITY\b/i.test(scannable) ? ['entity' as const] : []),
  ];
}

export function isNarrativeXhtmlWellformed(div: string): boolean {
  try {
    const scannable = withoutCommentsAndCdata(div);
    if (/&(?!(?:[a-zA-Z][a-zA-Z0-9]*|#[0-9]+|#x[0-9a-fA-F]+);)/.test(scannable)) {
      return false;
    }

    // XHTML is XML: an empty element such as <br> must close itself and duplicate attributes are invalid.
    const openTags: string[] = [];
    const tagRegex = /<\/?((?:[a-zA-Z][a-zA-Z0-9._-]*:)?[a-zA-Z][a-zA-Z0-9._-]*)((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/g;
    let match: RegExpExecArray | null;
    while ((match = tagRegex.exec(scannable)) !== null) {
      const fullMatch = match[0];
      const tagName = match[1];
      if (!fullMatch.startsWith('</')) {
        const attrNames = parseTagAttributeNames(match[2]);
        if (new Set(attrNames).size !== attrNames.length) return false;
      }
      if (fullMatch.endsWith('/>')) continue;
      if (fullMatch.startsWith('</')) {
        if (openTags.length === 0 || openTags.pop() !== tagName) return false;
      } else {
        openTags.push(tagName);
      }
    }
    return openTags.length === 0;
  } catch {
    return false;
  }
}

export function hasValidNarrativeRoot(div: string): boolean {
  const trimmed = div.replace(/^<\?xml[^?]*\?>/, '').replace(/^\s+/, '');
  const divMatch = trimmed.match(/^<([a-zA-Z][a-zA-Z0-9]*:)?div\b[^>]*>/);
  if (!divMatch) return false;
  const rootTag = divMatch[0];
  const prefix = divMatch[1];
  if (prefix) {
    const namespacePrefix = prefix.slice(0, -1);
    const namespace = rootTag.match(
      new RegExp(`\\bxmlns:${namespacePrefix}\\s*=\\s*(["'])([^"']*)\\1`),
    );
    return namespace?.[2] === 'http://www.w3.org/1999/xhtml';
  }
  return rootTag.match(/\bxmlns\s*=\s*(["'])([^"']*)\1/)?.[2]
    === 'http://www.w3.org/1999/xhtml';
}

export function findForbiddenNarrativePatterns(div: string): string[] {
  const scannable = withoutCommentsAndCdata(div);
  return FORBIDDEN_PATTERNS.filter(pattern => pattern.test(scannable)).map(pattern => pattern.source);
}

export function findDisallowedNarrativeElements(div: string): string[] {
  const scannable = withoutCommentsAndCdata(div);
  const disallowed: string[] = [];
  const tagRegex = /<([a-zA-Z][a-zA-Z0-9._-]*:)?([a-zA-Z][a-zA-Z0-9._-]*)(?:[^>"']|"[^"]*"|'[^']*')*>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(scannable)) !== null) {
    const tagName = match[2];
    if (!ALLOWED_ELEMENTS.has(tagName) && !disallowed.includes(tagName)) {
      disallowed.push(tagName);
    }
  }
  return disallowed;
}

export function findInvalidNarrativeAttributes(
  div: string,
): Array<{ element: string; attribute: string }> {
  const scannable = withoutCommentsAndCdata(div);
  const invalid: Array<{ element: string; attribute: string }> = [];
  const tagRegex = /<([a-zA-Z][a-zA-Z0-9._-]*:)?([a-zA-Z][a-zA-Z0-9._-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(scannable)) !== null) {
    const tagName = match[2];
    for (const attribute of parseTagAttributeNames(match[3])) {
      if (attribute.startsWith('xmlns') || GLOBAL_ATTRIBUTES.has(attribute)) continue;
      if (!ELEMENT_ATTRIBUTES.has(`${tagName}.${attribute}`)) invalid.push({ element: tagName, attribute });
    }
  }
  return invalid;
}

/**
 * Find `xml:space` attributes in narrative XHTML. Per FHIR XHTML rules and the
 * HL7 reference validator, `xml:space` has a fixed value of `preserve` and its
 * use is discouraged (informational); any other value is invalid.
 */
export function findXmlSpaceAttributes(
  div: string,
): Array<{ element: string; value: string }> {
  if (!div.includes('xml:space')) return [];
  const scannable = withoutCommentsAndCdata(div);
  const found: Array<{ element: string; value: string }> = [];
  // Require whitespace before attributes and forbid '<' inside tags/values (XML 1.0 §2.3)
  // so unclosed tags stay strictly O(N) with zero regex backtracking.
  const tagRegex = /<(?:[a-zA-Z][a-zA-Z0-9._-]*:)?([a-zA-Z][a-zA-Z0-9._-]*)\s((?:[^<>"']|"[^<"]*"|'[^<']*')*)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(scannable)) !== null) {
    const tagName = match[1];
    for (const [attrName, rawValue] of parseTagAttributes(match[2])) {
      if (attrName === 'xml:space') {
        found.push({ element: tagName, value: decodeXhtmlEntities(rawValue ?? '') });
      }
    }
  }
  return found;
}

/**
 * Ids and `<a name>` anchors that more than one node below the root carries,
 * with how often, in the reference validator's order (checkForDuplicateIds):
 * ids and anchor names share one namespace, and an anchor naming its own
 * element's id counts once.
 */
export function findDuplicateNarrativeIds(div: string): Array<{ id: string; count: number }> {
  const counts = new Map<string, number>();
  const count = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);
  const tags = withoutCommentsAndCdata(div)
    .matchAll(/<(?:[a-zA-Z][a-zA-Z0-9._-]*:)?([a-zA-Z][a-zA-Z0-9._-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g);
  let isRoot = true;
  for (const [, tagName, attributeText] of tags) {
    if (isRoot) {
      isRoot = false;
      continue;
    }
    const attributes = new Map(parseTagAttributes(attributeText));
    const rawId = attributes.get('id');
    const id = rawId === undefined ? undefined : decodeXhtmlEntities(rawId);
    if (id !== undefined) count(id);
    const rawName = tagName === 'a' ? attributes.get('name') : undefined;
    const name = rawName === undefined ? undefined : decodeXhtmlEntities(rawName);
    if (name !== undefined && name !== id) count(name);
  }
  return [...counts.keys()]
    .filter(id => (counts.get(id) ?? 0) > 1)
    .sort()
    .map(id => ({ id, count: counts.get(id) ?? 0 }));
}

const URL_PUNCTUATION = new Set([...";?:@&=+$.,/%-_~#[]!'()*|"]);

/**
 * `<a href>` and `<img src>` values the reference validator rejects
 * (UrlUtil.checkValidUrl): empty, or with a character that is no letter,
 * digit or URL punctuation — a space, `"`, `<`, `{`. A `data:` URL answers to
 * its own rules instead.
 */
export function findInvalidNarrativeUrls(div: string): Array<{ url: string; invalid: string[] }> {
  const findings: Array<{ url: string; invalid: string[] }> = [];
  const tags = withoutCommentsAndCdata(div)
    .matchAll(/<(?:[a-zA-Z][a-zA-Z0-9]*:)?(a|area|img)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g);
  for (const [, tagName, attributeText] of tags) {
    const targetAttr = tagName === 'img' ? 'src' : 'href';
    for (const [attrName, raw] of parseTagAttributes(attributeText)) {
      if (attrName !== targetAttr || raw === undefined) continue;
      const url = decodeXhtmlEntities(raw);
      if (url.startsWith('data:')) continue;
      const invalid = [...url].filter(ch => !/[\p{L}\p{Nl}\p{Nd}]/u.test(ch) && !URL_PUNCTUATION.has(ch));
      if (url.length === 0 || invalid.length > 0) findings.push({ url, invalid });
    }
  }
  return findings;
}

const NAMED_ENTITY_DECODINGS = new Map<string, string>([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', '\u00a0'],
]);

export function hasNonWhitespaceNarrativeContent(div: string): boolean {
  const scannable = withoutCommentsAndCdata(div);
  // txt-2 counts images only when they carry a src attribute.
  for (const image of scannable.matchAll(/<(?:[a-zA-Z][a-zA-Z0-9]*:)?img\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    if (parseTagAttributeNames(image[1]).includes('src')) return true;
  }
  const text = decodeXhtmlEntities(scannable.replace(/<[^>]*>/g, ''));
  return hasCharAboveSpace(text);
}

// Java's String.trim() strips only chars <= U+0020, so &nbsp; (U+00A0)
// counts as content. \S must not be used here because JS regexes treat
// U+00A0 as whitespace and would diverge from the reference validator.
function hasCharAboveSpace(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) > 0x20) return true;
  }
  return false;
}

/** The named references XML itself defines; FHIR parses narrative XHTML as XML, without the XHTML DTD. */
const XML_ENTITY_NAMES = new Set(['amp', 'lt', 'gt', 'quot', 'apos']);

/** HTML named entities (`&trade;`) no XML parser without the DTD resolves, as the reference validator reports them. */
export function findIllegalXhtmlEntities(xhtml: string): string[] {
  const names = [...withoutCommentsAndCdata(xhtml).matchAll(/&([a-zA-Z][a-zA-Z0-9]*);/g)]
    .map(match => match[1])
    .filter(name => !XML_ENTITY_NAMES.has(name));
  return [...new Set(names)].map(name => `&${name};`);
}

function decodeXhtmlEntities(text: string): string {
  return text.replace(
    /&#x([0-9a-fA-F]+);|&#([0-9]+);|&([a-zA-Z][a-zA-Z0-9]*);/g,
    (_entity, hexCode, decimalCode, name) => {
      if (hexCode || decimalCode) {
        const codePoint = hexCode ? parseInt(hexCode, 16) : parseInt(decimalCode, 10);
        return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\ufffd';
      }
      // Unknown named entities decode to the replacement char so they
      // still register as visible content.
      return NAMED_ENTITY_DECODINGS.get(name) ?? '\ufffd';
    },
  );
}

function withoutCommentsAndCdata(value: string): string {
  return value
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

function parseTagAttributeNames(value: string): string[] {
  return parseTagAttributes(value).map(([name]) => name);
}

function parseTagAttributes(value: string): Array<[name: string, value: string | undefined]> {
  const attributes: Array<[string, string | undefined]> = [];
  let index = 0;
  while (index < value.length) {
    index = skipWhitespace(value, index);
    if (index >= value.length || value[index] === '/' || value[index] === '>') break;
    const nameStart = index;
    while (
      index < value.length
      && !isWhitespace(value[index])
      && !['=', '/', '>'].includes(value[index])
    ) index += 1;
    if (index === nameStart) {
      index += 1;
      continue;
    }
    const name = value.slice(nameStart, index);
    index = skipWhitespace(value, index);
    if (value[index] !== '=') {
      attributes.push([name, undefined]);
      continue;
    }
    index = skipWhitespace(value, index + 1);
    const quote = value[index];
    if (quote === '"' || quote === "'") {
      const valueStart = index + 1;
      index = valueStart;
      while (index < value.length && value[index] !== quote) index += 1;
      attributes.push([name, value.slice(valueStart, index)]);
      if (index < value.length) index += 1;
    } else {
      const valueStart = index;
      while (
        index < value.length
        && !isWhitespace(value[index])
        && value[index] !== '/'
        && value[index] !== '>'
      ) index += 1;
      attributes.push([name, value.slice(valueStart, index)]);
    }
  }
  return attributes;
}

function skipWhitespace(value: string, index: number): number {
  while (index < value.length && isWhitespace(value[index])) index += 1;
  return index;
}

function isWhitespace(value: string | undefined): boolean {
  return value === ' ' || value === '\n' || value === '\r' || value === '\t' || value === '\f';
}

/**
 * Extract every fragment-link target from an xhtml fragment: `id="…"`
 * attribute values plus legacy `<a name="…">` anchors. The IG-publisher's
 * generated narratives anchor contained resources and questionnaire options
 * with `<a name>` (e.g. `hc<resourceId>/<containedId>`, `opt-item.<linkId>`),
 * and the HL7 validator resolves local hyperlinks against both anchor forms.
 * textLink separately requires an XHTML id; a legacy name is not that witness.
 */
export function extractAnchorTargets(div: string): Set<string> {
    const targets = new Set<string>();
    if (typeof div !== 'string' || div.length === 0) return targets;
    const scannable = div
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    const tagPattern = /<(?!\/|!|\?)[A-Za-z][A-Za-z0-9:.-]*\b[^>]*>/g;
    for (const tag of scannable.match(tagPattern) ?? []) {
        const idMatch = tag.match(/\bid\s*=\s*(["'])([^"']+)\1/i);
        if (idMatch?.[2]) targets.add(idMatch[2]);
        if (!/^<a\b/i.test(tag)) continue;
        // `[^\w-]` guard keeps attribute lookalikes such as data-name out.
        const nameMatch = tag.match(/[^\w-]name\s*=\s*(["'])([^"']+)\1/i);
        if (nameMatch?.[2]) targets.add(nameMatch[2]);
    }
    return targets;
}

/**
 * Extract `#id` fragment targets referenced by `<img src="#id">` inside an
 * XHTML narrative `div` (skipping HTML comments and CDATA sections).
 */
export function extractNarrativeImageFragmentIds(div: string): string[] {
    if (typeof div !== 'string' || !div.includes('#')) return [];
    const scannable = div
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    return [...scannable.matchAll(/<img\b[^>]*\bsrc\s*=\s*(["'])#([^"']+)\1/gi)].map(match => match[2]);
}

/**
 * An image drawn from inside the resource (`<img src="#diagram">`) names an
 * id the resource carries: a contained resource, an element, or an element of
 * one of its narratives.
 */
export function validateNarrativeImageSources(
    div: string,
    resource: Record<string, unknown>,
    path: string,
    resourceType: string,
): ValidationIssue[] {
    const sources = extractNarrativeImageFragmentIds(div);
    if (sources.length === 0) return [];
    const targets = fragmentTargets(resource, new Set());
    return sources.filter(targetId => !targets.has(targetId)).map(targetId => createValidationIssue({
        code: 'narrative-image-target-not-found',
        path,
        resourceType,
        customMessage: `Image source '#${targetId}' does not resolve`,
        severityOverride: 'error',
        details: { targetId },
    }));
}

/** textLink names an XHTML id and a structured data element independently. */
export function validateNarrativeTextLinks(
    resource: Record<string, unknown>,
    div: string,
    textExtensions: unknown[],
    path: string,
    resourceType: string,
    enclosingBundle?: Record<string, unknown>,
): ValidationIssue[] {
    const htmlIds = xhtmlIds(div);
    const issues: ValidationIssue[] = [];
    for (const [extIndex, extension] of textExtensions.entries()) {
        if (!isRecord(extension) || extension.url !== 'http://hl7.org/fhir/StructureDefinition/textLink') continue;
        const rawChildren = Array.isArray(extension.extension) ? extension.extension : [];
        const children = rawChildren.filter(isRecord);
        const selectorChild = children.find(child => child.url === 'selector' && typeof child.valueString === 'string');
        const selector = typeof selectorChild?.valueString === 'string' && selectorChild.valueString.trim().length > 0
            ? selectorChild.valueString.trim()
            : undefined;
        for (const [childIndex, child] of rawChildren.entries()) {
            if (!isRecord(child)) continue;
            if (child.url === 'htmlid' && typeof child.valueString === 'string'
                && child.valueString.length > 0 && !htmlIds.has(child.valueString)) {
                issues.push(createValidationIssue({
                    code: 'narrative-textlink-htmlid-not-found', path, resourceType,
                    customMessage: `The html id '${child.valueString}' was not found in the xhtml`,
                    severityOverride: 'error',
                }));
            }
            if (child.url !== 'data' || typeof child.valueUri !== 'string' || child.valueUri.length === 0) continue;
            const resolved = resolveTextLinkData(resource, child.valueUri, enclosingBundle);
            if (resolved.status === 'multiple') {
                issues.push(createValidationIssue({
                    code: 'narrative-textlink-target-multiple', path, resourceType,
                    customMessage: `Multiple matching targets for the textLink data reference '${child.valueUri}' were found in the resource`,
                    severityOverride: 'error',
                    details: { dataUri: child.valueUri },
                }));
                continue;
            }
            if (resolved.status === 'missing') {
                issues.push(textLinkDataIssue('missing', child.valueUri, path, resourceType, selector !== undefined));
                if (child.valueUri.startsWith('#')) {
                    issues.push(createValidationIssue({
                        code: 'structural-internal-uri-unresolved',
                        path: `${path}.extension[${extIndex}].extension[${childIndex}].valueUri`,
                        resourceType,
                        customMessage: `URI '${child.valueUri}' cannot be resolved within the resource`,
                        severityOverride: 'error',
                        details: { uri: child.valueUri },
                    }));
                }
                continue;
            }
            if (selector !== undefined) {
                const invalidSelectorMessage = validateSelectorAgainstTargetType(selector, resolved.targetType);
                if (invalidSelectorMessage) {
                    issues.push(createValidationIssue({
                        code: 'narrative-textlink-selector-invalid', path, resourceType,
                        customMessage: invalidSelectorMessage,
                        severityOverride: 'error',
                        details: { dataUri: child.valueUri, selector },
                    }));
                } else {
                    issues.push(textLinkDataIssue('unknown', child.valueUri, path, resourceType, true));
                }
            } else if (resolved.status === 'unknown') {
                issues.push(textLinkDataIssue('unknown', child.valueUri, path, resourceType, false));
            }
        }
    }
    return issues;
}

function validateSelectorAgainstTargetType(selector: string, targetType: string | undefined): string | undefined {
    if (!targetType) return undefined;
    const prefix = selector.match(/^([A-Z][A-Za-z0-9]+)(?=\s*(?:\.|$|\[|\())/)?.[1];
    if (!prefix || !KNOWN_FHIR_RESOURCE_TYPES.has(prefix) || prefix === 'Resource' || prefix === 'DomainResource') {
        return undefined;
    }
    if (prefix === targetType) return undefined;
    return `The textLink selector '${selector}' is invalid: The name '${prefix}' is not valid for target type '${targetType}'`;
}

function textLinkDataIssue(
    result: 'missing' | 'unknown', uri: string, path: string, resourceType: string, hasSelector: boolean,
): ValidationIssue {
    return createValidationIssue({
        code: result === 'missing' ? 'narrative-textlink-target-not-found' : 'narrative-textlink-target-unverified',
        path, resourceType, severityOverride: result === 'missing' ? 'error' : 'information',
        customMessage: result === 'missing'
            ? `The target of the textLink data reference '${uri}' was not found in the resource`
            : `The textLink data reference '${uri}' could not be verified with the available resource context and selection`,
        details: result === 'unknown' ? {
            validationComplete: false, validationStatus: 'incomplete',
            reason: hasSelector ? 'textlink-selector-unverified' : 'textlink-target-context-unavailable',
        } : undefined,
    });
}

function xhtmlIds(div: string): Set<string> {
    const targets = new Set<string>();
    const scannable = div.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    // Read complete quoted attributes so their text and lookalike names cannot supply an id.
    const tags = /<(?!\/|!|\?)[A-Za-z][A-Za-z0-9:.-]*(?:"[^"]*"|'[^']*'|[^'">])*?>/g;
    const attributes = /(?:^|\s)([A-Za-z_:][\w.:-]*)\s*=\s*(["'])(.*?)\2/gs;
    for (const tag of scannable.match(tags) ?? []) {
        for (const attribute of tag.matchAll(attributes)) {
            if (attribute[1] === 'id' && attribute[3]) targets.add(attribute[3]);
        }
    }
    return targets;
}

interface TextLinkResolution {
    status: 'present' | 'missing' | 'unknown' | 'multiple';
    targetType?: string;
}

function resolveTextLinkData(
    resource: Record<string, unknown>,
    uri: string,
    enclosingBundle?: Record<string, unknown>,
): TextLinkResolution {
    const entries = boundBundleEntries(resource, enclosingBundle);
    if (uri.startsWith('#')) {
        const fragment = uri.slice(1);
        const selfMatches = countElementIdMatches(resource, fragment);
        const siblingMatches = entries
            ? entries.filter(entry => isResource(entry.resource) && entry.resource.id === fragment).length
            : 0;
        if (selfMatches + siblingMatches > 0) return { status: 'present', targetType: String(resource.resourceType) };
        return { status: enclosingBundle && !entries ? 'unknown' : 'missing' };
    }
    const fragmentAt = uri.indexOf('#');
    const resourceUri = fragmentAt < 0 ? uri : uri.slice(0, fragmentAt);
    const selectedEntries = entries?.filter(entry => isResource(entry.resource)
        && (entry.fullUrl === resourceUri || (typeof entry.resource.id === 'string' && entry.resource.id.length > 0
            && resourceUri === `${entry.resource.resourceType}/${entry.resource.id}`)));
    const selected = selectedEntries?.length === 1 ? selectedEntries[0] : undefined;
    // No base URL, network fetch, or suffix match can attest an unavailable resource.
    if (!selected || !isRecord(selected.resource)) return { status: 'unknown' };
    const targetType = typeof selected.resource.resourceType === 'string' ? selected.resource.resourceType : undefined;
    if (fragmentAt < 0) return { status: 'present', targetType };
    const fragment = uri.slice(fragmentAt + 1);
    const count = (selected.id === fragment ? 1 : 0) + countElementIdMatches(selected.resource, fragment);
    if (count > 1) return { status: 'multiple', targetType };
    return { status: count === 1 ? 'present' : 'missing', targetType };
}

function boundBundleEntries(
    resource: Record<string, unknown>,
    bundle: Record<string, unknown> | undefined,
): Record<string, unknown>[] | undefined {
    if (bundle?.resourceType !== 'Bundle' || !Array.isArray(bundle.entry)) return undefined;
    const entries = bundle.entry.filter(isRecord).filter(entry => isResource(entry.resource));
    return entries.some(entry => entry.resource === resource) ? entries : undefined;
}

function isResource(value: unknown): value is Record<string, unknown> {
    return isRecord(value) && typeof value.resourceType === 'string' && value.resourceType.length > 0;
}

function countElementIdMatches(
    value: unknown,
    targetId: string,
    seen = new WeakSet<object>(),
): number {
    if (typeof value !== 'object' || value === null || seen.has(value)) return 0;
    seen.add(value);
    let count = 0;
    if (Array.isArray(value)) {
        for (const child of value) count += countElementIdMatches(child, targetId, seen);
        return count;
    }
    if (isRecord(value)) {
        if (value.id === targetId) count += 1;
        for (const child of Object.values(value)) count += countElementIdMatches(child, targetId, seen);
    }
    return count;
}

function fragmentTargets(value: unknown, targets: Set<string>): Set<string> {
    if (Array.isArray(value)) {
        for (const item of value) fragmentTargets(item, targets);
    } else if (isRecord(value)) {
        if (typeof value.id === 'string') targets.add(value.id);
        for (const [key, child] of Object.entries(value)) {
            if (key === 'div' && typeof child === 'string') extractAnchorTargets(child).forEach(id => targets.add(id));
            else fragmentTargets(child, targets);
        }
    }
    return targets;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
