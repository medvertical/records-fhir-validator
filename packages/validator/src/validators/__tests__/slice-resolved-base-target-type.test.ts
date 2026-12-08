import { describe, expect, it } from 'vitest';
import { matchResolvedTypeDiscriminator } from '../slice-type-discriminator.js';
import type { SliceDefinition } from '../slice-types.js';

describe('matchResolvedTypeDiscriminator base targetProfile matching', () => {
  it('matches a single closed slice targeting a core FHIR resource base URL without requiring meta.profile', () => {
    const slice: SliceDefinition = {
      sliceName: 'prosthesis',
      element: {
        id: 'Appointment.supportingInformation:prosthesis',
        path: 'Appointment.supportingInformation',
        sliceName: 'prosthesis',
        min: 0,
        max: '1',
        type: [{
          code: 'Reference',
          targetProfile: ['http://hl7.org/fhir/StructureDefinition/Device'],
        }],
      },
      min: 0,
      max: '1',
      type: [{
        code: 'Reference',
        targetProfile: ['http://hl7.org/fhir/StructureDefinition/Device'],
      }],
    };

    expect(
      matchResolvedTypeDiscriminator(
        { resourceType: 'Device', id: 'DeviceExample' },
        slice,
        '',
        [slice],
        '$this.resolve()',
      ),
    ).toBe(true);

    expect(
      matchResolvedTypeDiscriminator(
        { resourceType: 'Patient', id: 'PatientExample' },
        slice,
        '',
        [slice],
        '$this.resolve()',
      ),
    ).toBe(false);
  });

  it('does not blindly match a single slice targeting a custom profile URL when meta.profile is absent', () => {
    const slice: SliceDefinition = {
      sliceName: 'customDevice',
      element: {
        id: 'Appointment.supportingInformation:customDevice',
        path: 'Appointment.supportingInformation',
        sliceName: 'customDevice',
        min: 0,
        max: '1',
        type: [{
          code: 'Reference',
          targetProfile: ['http://example.org/StructureDefinition/CustomDevice'],
        }],
      },
      min: 0,
      max: '1',
      type: [{
        code: 'Reference',
        targetProfile: ['http://example.org/StructureDefinition/CustomDevice'],
      }],
    };

    expect(
      matchResolvedTypeDiscriminator(
        { resourceType: 'Device', id: 'DeviceExample' },
        slice,
        '',
        [slice],
        '$this.resolve()',
      ),
    ).toBe(false);
  });
});
