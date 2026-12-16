import { describe, expect, it } from 'vitest';
import { deepProfileValidator } from '../deep-profile-validator';
import type { StructureDefinition } from '../../core/structure-definition-types';

function patientWithIdMinLength(minLength: number): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/test/StructureDefinition/patient-min-length-profile',
    name: 'PatientMinLengthProfile',
    status: 'draft',
    kind: 'resource',
    abstract: false,
    type: 'Patient',
    snapshot: {
      element: [
        { id: 'Patient', path: 'Patient' },
        {
          id: 'Patient.id',
          path: 'Patient.id',
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/minLength',
            valueInteger: minLength,
          }],
        },
      ],
    },
  } as unknown as StructureDefinition;
}

describe('DeepProfileValidator — minLength extension', () => {
  it('flags strings shorter than the ElementDefinition minLength extension', () => {
    const structureDef = patientWithIdMinLength(20);
    const issues = deepProfileValidator.validate({
      resource: { resourceType: 'Patient', id: '8' },
      resourceType: 'Patient',
      structureDef,
    });

    expect(issues).toEqual([expect.objectContaining({
      code: 'profile-min-length-violation',
      path: 'Patient.id',
      severity: 'error',
    })]);
  });

  it('allows strings meeting or exceeding minLength and ignores non-string values', () => {
    const structureDef = patientWithIdMinLength(5);
    expect(deepProfileValidator.validate({
      resource: { resourceType: 'Patient', id: '12345' },
      resourceType: 'Patient',
      structureDef,
    })).toEqual([]);

    expect(deepProfileValidator.validate({
      resource: { resourceType: 'Patient', id: 123 as unknown as string },
      resourceType: 'Patient',
      structureDef,
    })).toEqual([]);
  });
});

describe('DeepProfileValidator — maxSize extension', () => {
  const maxSizeProfile = (maxSize: number): StructureDefinition => ({
    resourceType: 'StructureDefinition',
    url: 'http://hl7.org/fhir/test/StructureDefinition/dr-max-size',
    name: 'DrMaxSize',
    status: 'draft',
    kind: 'resource',
    abstract: false,
    type: 'DocumentReference',
    snapshot: {
      element: [
        { id: 'DocumentReference', path: 'DocumentReference' },
        {
          id: 'DocumentReference.content.attachment',
          path: 'DocumentReference.content.attachment',
          type: [{ code: 'Attachment' }],
          extension: [{
            url: 'http://hl7.org/fhir/StructureDefinition/maxSize',
            valueDecimal: maxSize,
          }],
        },
      ],
    },
  } as unknown as StructureDefinition);

  it('flags decoded Attachment data and stated Attachment.size exceeding maxSize', () => {
    const structureDef = maxSizeProfile(15);
    const overDecoded = Buffer.from('12345678901234567', 'utf8').toString('base64');

    expect(deepProfileValidator.validate({
      resource: {
        resourceType: 'DocumentReference',
        content: [{ attachment: { contentType: 'text/plain', data: overDecoded } }],
      },
      resourceType: 'DocumentReference',
      structureDef,
    })).toEqual([expect.objectContaining({
      code: 'profile-attachment-max-size',
      path: 'DocumentReference.content[0].attachment',
      severity: 'error',
      message: 'Attachment size is 17 bytes which exceeds the stated limit of 15 bytes',
    })]);

    expect(deepProfileValidator.validate({
      resource: {
        resourceType: 'DocumentReference',
        content: [{ attachment: { url: 'https://example.org/doc.pdf', size: 20 } }],
      },
      resourceType: 'DocumentReference',
      structureDef,
    })).toEqual([expect.objectContaining({
      code: 'profile-attachment-max-size',
      path: 'DocumentReference.content[0].attachment',
      severity: 'error',
      message: 'Attachment size is 20 bytes which exceeds the stated limit of 15 bytes',
    })]);
  });

  it('allows Attachments within the maxSize limit', () => {
    const structureDef = maxSizeProfile(15);
    const within = Buffer.from('123456789012345', 'utf8').toString('base64');
    expect(deepProfileValidator.validate({
      resource: {
        resourceType: 'DocumentReference',
        content: [{ attachment: { contentType: 'text/plain', data: within } }],
      },
      resourceType: 'DocumentReference',
      structureDef,
    })).toEqual([]);
  });
});
