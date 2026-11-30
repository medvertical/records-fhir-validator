import { describe, expect, it, vi } from 'vitest';
import { logger } from '../../logger.js';
import { SnapshotGenerator, registerSharedSnapshotGenerator } from '../../core/snapshot-generator.js';
import type { StructureDefinitionLoader } from '../../core/structure-definition-loader.js';
import type { StructureDefinition } from '../../core/structure-definition-types.js';
import {
  CONTENT_REFERENCE_PROFILE_EXT_URL,
  validateInstanceContentReferenceProfiles,
  validateSdContentReferenceProfiles,
} from '../content-reference-profile-validator.js';

describe('contentReferenceProfile shared SnapshotGenerator caching', () => {
  it('reuses registered shared SnapshotGenerator with zero warm regenerations on differential-only profiles', async () => {
    const baseUrl = 'https://example.test/StructureDefinition/BaseSection';
    const targetUrl = 'https://example.test/StructureDefinition/ReusableSection';
    const baseSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: baseUrl,
      name: 'BaseSection',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Basic',
      snapshot: {
        element: [
          { id: 'Basic', path: 'Basic', min: 0, max: '*' },
          { id: 'Basic.code', path: 'Basic.code', min: 0, max: '1', type: [{ code: 'CodeableConcept' }] },
        ],
      },
    };
    const targetDiffSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: targetUrl,
      name: 'ReusableSection',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Basic',
      baseDefinition: baseUrl,
      differential: {
        element: [
          { id: 'Basic.code', path: 'Basic.code', min: 1, max: '1' },
        ],
      },
    };
    const sourceSd: StructureDefinition = {
      resourceType: 'StructureDefinition',
      url: 'https://example.test/StructureDefinition/HostProfile',
      name: 'HostProfile',
      status: 'active',
      kind: 'resource',
      abstract: false,
      type: 'Basic',
      snapshot: {
        element: [
          { id: 'Basic', path: 'Basic', min: 0, max: '*' },
          {
            id: 'Basic.subject',
            path: 'Basic.subject',
            min: 0,
            max: '1',
            extension: [{ url: CONTENT_REFERENCE_PROFILE_EXT_URL, valueUri: `${targetUrl}#Basic` }],
          },
        ],
      },
    };

    const loadProfile = vi.fn(async (url: string) => (url === targetUrl ? targetDiffSd : url === baseUrl ? baseSd : null));
    const loader = {
      loadProfile,
      loadReferencedProfile: vi.fn(async (url: string) => (url === baseUrl ? baseSd : url === targetUrl ? targetDiffSd : null)),
      getDependencyCaptureScope: () => loader,
    } as unknown as StructureDefinitionLoader;
    registerSharedSnapshotGenerator(loader, new SnapshotGenerator(loader));

    const infoSpy = vi.spyOn(logger, 'info');
    try {
      const generatingCount = () => infoSpy.mock.calls.filter(([msg]) => msg === '[SnapshotGenerator] Generating snapshot').length;
      const resource = { resourceType: 'Basic', subject: {} };

      for (let run = 0; run < 3; run++) {
        const instanceIssues = await validateInstanceContentReferenceProfiles(
          resource,
          sourceSd,
          'R5',
          loadProfile,
          new Map(),
          loader,
        );
        expect(instanceIssues.some(issue => issue.code === 'structural-cardinality-min')).toBe(true);
        const sdIssues = await validateSdContentReferenceProfiles(sourceSd, 'R5', loader);
        expect(sdIssues).toEqual([]);
      }
      expect(generatingCount()).toBe(1);
    } finally {
      infoSpy.mockRestore();
    }
  });
});
