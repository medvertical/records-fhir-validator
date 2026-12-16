export { parseFhirNdjson } from './fhir-ndjson-input.js';
export { parseFhirXml } from './fhir-xml-input.js';
export { parseFhirJson } from './fhir-json-input.js';
export {
  applyResourceRawFormat,
  copyResourceRawFormat,
  extractResourceRawFormat,
  getResourceRawFormat,
  recordResourceRawFormat,
  type ResourceRawFormat,
} from './raw-format.js';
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
} from './fhir-input-types.js';
