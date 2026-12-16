import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CodeSystemReferenceLookupCache,
  validateCodeSystemReference,
} from '../terminology-code-system-reference-rules';
import { validateExternalCodeSystems } from '../terminology-external-code-system-rules';
import { setProfileSource } from '../../../persistence';
import { ValueSetCache } from '../../../validators/valueset-cache';
import { ValueSetValidator } from '../../../validators/valueset-validator';

describe('terminology CodeSystem reference rules', () => {
  afterEach(() => {
    setProfileSource({});
  });

  it('leaves a non-string Coding.system to structural type validation', async () => {
    await expect(
      validateCodeSystemReference(
        { system: { invalidType: true }, code: 'x' },
        'Observation.code.coding',
        0,
        true,
        'syntax',
        'R4',
      ),
    ).resolves.toEqual([]);
  });

  it('reports a relative Coding.system as an absolute-reference error and keeps resolution evidence separate', async () => {
    const coding = { system: 'Location1', code: 'Location' };

    const syntaxIssues = await validateCodeSystemReference(
      coding,
      'Measure.subjectCodeableConcept.coding',
      0,
      false,
      'syntax',
      'R4',
    );
    const resolutionIssues = await validateCodeSystemReference(
      coding,
      'Measure.subjectCodeableConcept.coding',
      0,
      false,
      'not-found',
      'R4',
    );

    expect(syntaxIssues).toContainEqual(
      expect.objectContaining({
        severity: 'error',
        code: 'terminology-codesystem-url-not-absolute',
        path: 'Measure.subjectCodeableConcept.coding.system',
      }),
    );
    expect(resolutionIssues).toContainEqual(
      expect.objectContaining({
        severity: 'warning',
        code: 'terminology-codesystem-unresolvable',
        path: 'Measure.subjectCodeableConcept.coding.system',
        details: expect.objectContaining({ validationComplete: false, validationStatus: 'incomplete' }),
      }),
    );
  });

  it('rejects a Coding.system that resolves to a ValueSet', async () => {
    const issues = await validateCodeSystemReference(
      { system: 'http://hl7.org/fhir/ValueSet/communication-category', code: 'alert' },
      'Communication.category[0].coding',
      0,
      true,
      'syntax',
      'R4',
    );

    expect(issues).toContainEqual(expect.objectContaining({
      severity: 'error',
      code: 'terminology-coding-system-valueset',
      path: 'Communication.category[0].coding[0].system',
    }));
  });

  it('accepts a CodeSystem canonical that merely contains a ValueSet path segment', async () => {
    // R4 core's formatcodes ValueSet includes exactly this IHE CodeSystem URL.
    const coding = {
      system: 'http://ihe.net/fhir/ValueSet/IHE.FormatCode.codesystem',
      code: 'urn:ihe:iti:xds:2017:mimeTypeSufficient',
    };

    const issues = [
      ...await validateCodeSystemReference(coding, 'DocumentReference.content[0].format', 0, false, 'syntax', 'R4'),
      ...await validateCodeSystemReference(coding, 'DocumentReference.content[0].format', 0, false, 'not-found', 'R4'),
    ];

    expect(issues.filter(issue => issue.severity === 'error')).toEqual([]);
  });

  it('does not pass malformed Coding fields into CodeSystem resolution', async () => {
    const valueSetValidator = {
      validateCodeInCodeSystem: () => {
        throw new Error('must not be called for malformed Coding fields');
      },
    };

    await expect(
      validateExternalCodeSystems(
        { system: { invalidType: true }, code: 'x' },
        'Observation.code.coding',
        valueSetValidator,
        'R4',
      ),
    ).resolves.toEqual([]);
  });

  it('uses the tenant-scoped host package source before reporting an unknown canonical', async () => {
    const hasCodeSystem = vi.fn().mockResolvedValue(true);
    setProfileSource({ hasCodeSystem });

    const issues = await validateCodeSystemReference(
      {
        system: 'https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/CodeSystem/mii-cs-mtb-follow-up-status',
        code: 'completed',
      },
      'Task.code.coding',
      0,
      false,
      'not-found',
      'R4',
      { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
    );

    expect(issues).toEqual([]);
    expect(hasCodeSystem).toHaveBeenCalledWith(
      'https://www.medizininformatik-initiative.de/fhir/ext/modul-mtb/CodeSystem/mii-cs-mtb-follow-up-status',
      undefined,
      { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
    );
  });

  it('uses the cache owned by the calling terminology executor', async () => {
    const cache = new ValueSetCache();
    const system = 'http://example.test/CodeSystem/owned';
    cache.setCodeSystem(system, {
      resourceType: 'CodeSystem',
      url: system,
      status: 'active',
      content: 'complete',
      concept: [{ code: 'A' }],
    });

    const issues = await validateCodeSystemReference(
      { system, code: 'A' },
      'Observation.code.coding',
      0,
      false,
      'not-found',
      'R4',
      undefined,
      cache,
    );

    expect(issues).toEqual([]);
  });

  it('does not treat a trusted publisher namespace as CodeSystem resolution evidence', async () => {
    const hasCodeSystem = vi.fn().mockResolvedValue(false);
    setProfileSource({ hasCodeSystem });
    const cache = new ValueSetCache();
    const definitionLookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();
    expect(definitionLookup.packageLoader.getPackageDirectories()).toEqual([]);
    const issues = await validateCodeSystemReference(
      { system: 'http://fhir.de/CodeSystem/ask', code: '1234', version: '2027.0.0-ballot' },
      'Medication.ingredient.itemCodeableConcept.coding',
      0,
      false,
      'not-found',
      'R4',
      { organizationId: 7, serverId: 314, fhirVersion: 'R4' },
      cache,
      new CodeSystemReferenceLookupCache(),
      definitionLookup,
    );

    expect(issues).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'terminology-codesystem-unresolvable',
      path: 'Medication.ingredient.itemCodeableConcept.coding.system',
      details: expect.objectContaining({ codeSystemVersion: '2027.0.0-ballot' }),
    }));
    expect(hasCodeSystem).toHaveBeenCalledOnce();
  });

  it('caches a tenant-scoped negative package lookup briefly before retrying it', async () => {
    vi.useFakeTimers();
    try {
      const hasCodeSystem = vi.fn().mockResolvedValue(false);
      setProfileSource({ hasCodeSystem });
      const cache = new ValueSetCache();
      const definitionLookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();
      const coding = {
        system:
          'https://www.medizininformatik-initiative.de/fhir/modul-consent/CodeSystem/mii-cs-consent-version-modules',
        code: '2.16.840.1.113883.3.1937.777.24.2.184',
      };
      const context = {
        organizationId: 7,
        serverId: 314,
        fhirVersion: 'R4' as const,
      };
      const lookupCache = new CodeSystemReferenceLookupCache();

      await validateCodeSystemReference(
        coding,
        'Consent.category.coding',
        0,
        false,
        'not-found',
        'R4',
        context,
        cache,
        lookupCache,
        definitionLookup,
      );
      await validateCodeSystemReference(
        coding,
        'Consent.category.coding',
        0,
        false,
        'not-found',
        'R4',
        context,
        cache,
        lookupCache,
        definitionLookup,
      );
      expect(hasCodeSystem).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_001);
      await validateCodeSystemReference(
        coding,
        'Consent.category.coding',
        0,
        false,
        'not-found',
        'R4',
        context,
        cache,
        lookupCache,
        definitionLookup,
      );
      expect(hasCodeSystem).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports unloaded synthetic http://hl7.org/fhir/test/ CodeSystems as unresolvable while staying silent when cached (Fix #75)', async () => {
    const emptyCache = new ValueSetCache();
    const emptyLookup = new ValueSetValidator(emptyCache, undefined, []).getDefinitionLookup();
    const syntheticSystem = 'http://hl7.org/fhir/test/CodeSystem/imaginary';

    const missing = await validateCodeSystemReference(
      { system: syntheticSystem, code: 'code-a' },
      'Composition.section[0].code.coding',
      0,
      true,
      'not-found',
      'R4',
      undefined,
      emptyCache,
      new CodeSystemReferenceLookupCache(),
      emptyLookup,
    );
    expect(missing).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'terminology-codesystem-unresolvable',
      path: 'Composition.section[0].code.coding[0].system',
    }));

    const loadedCache = new ValueSetCache();
    loadedCache.setCodeSystem(syntheticSystem, {
      resourceType: 'CodeSystem',
      url: syntheticSystem,
      status: 'active',
      content: 'complete',
      concept: [{ code: 'code-a' }],
    });
    const loadedLookup = new ValueSetValidator(loadedCache, undefined, []).getDefinitionLookup();
    const present = await validateCodeSystemReference(
      { system: syntheticSystem, code: 'code-a' },
      'Composition.section[0].code.coding',
      0,
      true,
      'not-found',
      'R4',
      undefined,
      loadedCache,
      new CodeSystemReferenceLookupCache(),
      loadedLookup,
    );
    expect(present).toEqual([]);
  });

  it('reports terminology-codesystem-unresolvable when an explicit Coding.version mismatches all local definitions (Fix #76)', async () => {
    const system = 'http://terminology.hl7.org/CodeSystem/v3-MaritalStatus';
    const cache = new ValueSetCache();
    cache.setCodeSystem(system, {
      resourceType: 'CodeSystem',
      url: system,
      version: '5.0.0',
      status: 'active',
      content: 'complete',
      concept: [{ code: 'M' }],
    });
    const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

    const mismatched = await validateCodeSystemReference(
      { system, version: '1.0.0', code: 'M' },
      'Patient.maritalStatus.coding',
      0,
      true,
      'not-found',
      'R4',
      undefined,
      cache,
      new CodeSystemReferenceLookupCache(),
      lookup,
    );
    expect(mismatched).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'terminology-codesystem-unresolvable',
      path: 'Patient.maritalStatus.coding[0].system',
      message: `A definition for CodeSystem '${system}' version '1.0.0' could not be found, so the code cannot be validated`,
    }));

    const exact = await validateCodeSystemReference(
      { system, version: '5.0.0', code: 'M' },
      'Patient.maritalStatus.coding',
      0,
      true,
      'not-found',
      'R4',
      undefined,
      cache,
      new CodeSystemReferenceLookupCache(),
      lookup,
    );
    expect(exact).toEqual([]);

    const prefixMatch = await validateCodeSystemReference(
      { system, version: '5.0.0.1', code: 'M' },
      'Patient.maritalStatus.coding',
      0,
      true,
      'not-found',
      'R4',
      undefined,
      cache,
      new CodeSystemReferenceLookupCache(),
      lookup,
    );
    expect(prefixMatch).toEqual([]);

    cache.setCodeSystem(`${system}|1.0.0`, {
      resourceType: 'CodeSystem',
      url: system,
      version: '1.0.0',
      status: 'active',
      content: 'complete',
      concept: [{ code: 'M' }],
    });
    const cachedVersioned = await validateCodeSystemReference(
      { system, version: '1.0.0', code: 'M' },
      'Patient.maritalStatus.coding',
      0,
      true,
      'not-found',
      'R4',
      undefined,
      cache,
      new CodeSystemReferenceLookupCache(),
      lookup,
    );
    expect(cachedVersioned).toEqual([]);
  });

  it('flags undefined ISO URNs such as urn:iso:std:iso:6710:2017 while keeping known ISO CodeSystems allowed', async () => {
    setProfileSource({ hasCodeSystem: vi.fn().mockResolvedValue(false) });
    const cache = new ValueSetCache();
    const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

    const unknownIso = await validateCodeSystemReference(
      { system: 'urn:iso:std:iso:6710:2017', code: 'yellow' },
      'SpecimenDefinition.typeTested[0].container.cap.coding',
      0,
      true,
      'not-found',
      'R5',
      undefined,
      cache,
      new CodeSystemReferenceLookupCache(),
      lookup,
    );
    expect(unknownIso).toHaveLength(1);
    expect(unknownIso[0].code).toBe('terminology-codesystem-unresolvable');
    expect(unknownIso[0].severity).toBe('warning');

    for (const system of ['urn:iso:std:iso:3166', 'urn:iso:std:iso:4217', 'urn:iso:std:iso:11073:10101']) {
      const allowed = await validateCodeSystemReference(
        { system, code: 'DE' },
        'Observation.code.coding',
        0,
        true,
        'not-found',
        'R5',
        undefined,
        cache,
        new CodeSystemReferenceLookupCache(),
        lookup,
      );
      expect(allowed).toEqual([]);
    }
  });

  it('flags SNOMED edition URIs placed in Coding.system while keeping base SNOMED CT system valid (Fix #107)', async () => {
    setProfileSource({ hasCodeSystem: vi.fn().mockResolvedValue(false) });
    const cache = new ValueSetCache();
    const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

    const editionAsSystem = await validateCodeSystemReference(
      { system: 'http://snomed.info/sct/32506021000036107/version/20170403', code: '132037003' },
      'Basic.code.coding', 0, true, 'not-found', 'R5', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
    );
    expect(editionAsSystem).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'terminology-codesystem-unresolvable',
      path: 'Basic.code.coding[0].system',
    }));

    const baseSnomed = await validateCodeSystemReference(
      { system: 'http://snomed.info/sct', code: '132037003' },
      'Basic.code.coding', 0, true, 'not-found', 'R5', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
    );
    expect(baseSnomed).toEqual([]);
  });

  it('flags http://fhir.ch/ig/local while keeping published http://fhir.ch/ig/ch-* systems allowed (Fix #108)', async () => {
    setProfileSource({ hasCodeSystem: vi.fn().mockResolvedValue(false) });
    const cache = new ValueSetCache();
    const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

    const localSystem = await validateCodeSystemReference(
      { system: 'http://fhir.ch/ig/local', code: 'local-1' },
      'Observation.code.coding', 1, true, 'not-found', 'R5', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
    );
    expect(localSystem).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'terminology-codesystem-unresolvable',
      path: 'Observation.code.coding[1].system',
    }));

    const publishedCh = await validateCodeSystemReference(
      { system: 'http://fhir.ch/ig/ch-core/CodeSystem/example', code: '1' },
      'Observation.code.coding', 1, true, 'not-found', 'R5', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
    );
    expect(publishedCh).toEqual([]);
  });

  it('flags invalid non-numeric LOINC Coding.version while keeping numeric versions valid (Fix #109)', async () => {
    setProfileSource({ hasCodeSystem: vi.fn().mockResolvedValue(false) });
    const cache = new ValueSetCache();
    const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

    const currentVersion = await validateCodeSystemReference(
      { system: 'http://loinc.org', version: 'current', code: '56445-0' },
      'Composition.type.coding', 0, true, 'not-found', 'R4', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
    );
    expect(currentVersion).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'terminology-codesystem-unresolvable',
      path: 'Composition.type.coding[0].system',
      message: "A definition for CodeSystem 'http://loinc.org' version 'current' could not be found, so the code cannot be validated",
    }));

    const numericVersion = await validateCodeSystemReference(
      { system: 'http://loinc.org', version: '2.77', code: '56445-0' },
      'Composition.type.coding', 0, true, 'not-found', 'R4', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
    );
    expect(numericVersion).toEqual([]);
  });

  it('flags http://www.genenames.org/geneId when no CodeSystem definition is available (Fix #114)', async () => {
    setProfileSource({ hasCodeSystem: vi.fn().mockResolvedValue(false) });
    const cache = new ValueSetCache();
    const lookup = new ValueSetValidator(cache, undefined, []).getDefinitionLookup();

    const hgnc = await validateCodeSystemReference(
      { system: 'http://www.genenames.org/geneId', code: 'HGNC:11389' },
      'Observation.component[0].valueCodeableConcept.coding', 0, true, 'not-found', 'R4', undefined, cache, new CodeSystemReferenceLookupCache(), lookup,
    );
    expect(hgnc).toContainEqual(expect.objectContaining({
      severity: 'warning',
      code: 'terminology-codesystem-unresolvable',
      path: 'Observation.component[0].valueCodeableConcept.coding[0].system',
    }));
  });
});
