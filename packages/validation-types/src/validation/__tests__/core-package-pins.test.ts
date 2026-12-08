import { describe, expect, it } from 'vitest';
import {
  FHIR_CORE_EXTENSION_PACKAGE_SET,
  FHIR_CORE_EXTENSION_PACKAGE_VERSIONS,
  FHIR_CORE_PACKAGE_SET,
  FHIR_CORE_PACKAGE_VERSIONS,
  FHIR_CORE_TERMINOLOGY_PACKAGE_SET,
  FHIR_CORE_TERMINOLOGY_PACKAGE_VERSIONS,
} from '../index.js';

describe('FHIR core package pins', () => {
  it('pins R4B core as a distinct maintenance-release package', () => {
    expect(FHIR_CORE_PACKAGE_SET)
      .toHaveLength(Object.keys(FHIR_CORE_PACKAGE_VERSIONS).length);
    expect(FHIR_CORE_PACKAGE_SET).toContainEqual({
      id: 'hl7.fhir.r4b.core',
      version: '4.3.0',
    });
  });

  it('pins core terminology packages for deterministic local binding checks', () => {
    expect(FHIR_CORE_TERMINOLOGY_PACKAGE_SET)
      .toHaveLength(Object.keys(FHIR_CORE_TERMINOLOGY_PACKAGE_VERSIONS).length);
    expect(FHIR_CORE_TERMINOLOGY_PACKAGE_SET).toContainEqual({
      id: 'hl7.terminology.r5',
      version: '7.1.0',
    });
  });

  it('pins core extension packages for deterministic local extension checks', () => {
    expect(FHIR_CORE_EXTENSION_PACKAGE_SET)
      .toHaveLength(Object.keys(FHIR_CORE_EXTENSION_PACKAGE_VERSIONS).length);
    expect(FHIR_CORE_EXTENSION_PACKAGE_SET).toContainEqual({
      id: 'hl7.fhir.uv.extensions.r4',
      version: '5.3.0',
    });
    expect(FHIR_CORE_EXTENSION_PACKAGE_SET).toContainEqual({
      id: 'hl7.fhir.uv.extensions.r5',
      version: '5.3.0',
    });
  });
});
