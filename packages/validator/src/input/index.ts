export { parseFhirNdjson } from './issue-source-location.js';
export { parseFhirXml } from './fhir-xml-node-converter.js';
export { parseFhirJson } from './issue-source-location.js';
export {
  applyResourceRawFormat,
  copyResourceRawFormat,
  extractResourceRawFormat,
  getResourceRawFormat,
  recordResourceRawFormat,
  type ResourceRawFormat,
} from './fhir-xml-node-converter.js';
export { buildJsonSourceMap, JsonSourceMap } from '../core/json-source-map.js';
export {
  attachSourceLocationsToIssues,
  fhirPathToJsonPointer,
  resolveIssueSourceLocation,
  type IssueSourceMap,
} from './issue-source-location.js';
export type {
  FhirInputDiagnostic,
  FhirInputLimits,
  FhirInputLocation,
  ParsedFhirInput,
} from './fhir-xml-schema-cursor.js';
