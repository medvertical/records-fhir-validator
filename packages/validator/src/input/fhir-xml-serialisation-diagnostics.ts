import type { FhirInputDiagnostic, FhirInputLocation } from './fhir-input-types.js';
import { isComplexXmlType } from './fhir-xml-schema-cursor.js';

const XHTML_XML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';

/** Attributes FHIR XML defines on an ordinary element. */
const ALLOWED_ATTRIBUTES = new Set(['value', 'id', 'url']);

export interface XmlDiagnosticNode {
  local: string;
  uri: string;
  attributes: Array<{ local: string; name: string; uri: string; value: string }>;
  children: unknown[];
  content: Array<unknown | string>;
  location: FhirInputLocation;
}

/**
 * Collect FHIR XML serialisation diagnostics (stray mixed text, empty known
 * elements, empty attributes, and undefined attributes) before conversion.
 */
export function collectSerialisationDiagnostics(
  node: XmlDiagnosticNode,
  path: string,
  declaredType: string | undefined,
  diagnostics: FhirInputDiagnostic[],
  known: boolean,
): void {
  // Non-XHTML elements in FHIR XML never carry mixed text content — including
  // elements that also have child elements (such as a templated Bundle).
  let hasNonWhitespaceText = false;
  if (known) {
    for (const item of node.content) {
      if (typeof item !== 'string') continue;
      const trimmed = item.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
      if (trimmed.length === 0) continue;
      hasNonWhitespaceText = true;
      diagnostics.push({
        code: 'xml-text-not-allowed',
        path,
        message: `Text should not be present ('${trimmed}')`,
        location: node.location,
      });
    }
  }
  if (
    known
    && declaredType !== 'xhtml'
    && node.uri !== XHTML_XML_NAMESPACE
    && node.children.length === 0
    && !hasNonWhitespaceText
    && !node.attributes.some((attribute) => attribute.uri !== XMLNS_NAMESPACE)
  ) {
    diagnostics.push({
      code: 'xml-element-empty',
      path,
      message: 'Element must have some content',
      location: node.location,
    });
  }
  for (const attribute of node.attributes) {
    if (attribute.uri === XMLNS_NAMESPACE) continue;
    if (attribute.uri === '' && ALLOWED_ATTRIBUTES.has(attribute.local)
      && !(attribute.local === 'value' && isComplexXmlType(declaredType))) {
      // An attribute written as `url=""` carries no value. The conversion
      // drops it, so afterwards it is indistinguishable from an attribute
      // that was never written at all.
      if (attribute.value.length === 0) {
        diagnostics.push({
          code: 'xml-attribute-empty',
          path,
          message: 'value cannot be empty',
          location: node.location,
        });
      }
      continue;
    }
    diagnostics.push({
      code: 'xml-attribute-undefined',
      path,
      message: `Undefined attribute '@${attribute.uri ? attribute.name : attribute.local}' on ${node.local}`
        + (declaredType ? ` for type ${declaredType}` : ''),
      location: node.location,
    });
  }
}
