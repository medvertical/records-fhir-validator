import type { ValidationIssue } from '@records-fhir/validation-types';
import { createValidationIssue } from '../issues/index.js';
import { KNOWN_FHIR_RESOURCE_TYPES } from '../reference/reference-resource-types.js';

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
