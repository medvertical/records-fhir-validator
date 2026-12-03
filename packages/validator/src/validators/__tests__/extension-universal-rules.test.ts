/** Severity contract for unresolved extension URLs (reference-validator parity). */

import { describe, expect, it, vi } from 'vitest';
import { validateUniversalExtensionRules } from '../extension-universal-rules';
import type { ExtensionValidationContext } from '../extension-types';

const context: ExtensionValidationContext = {
  resource: { resourceType: 'Patient', id: 'p1' },
  profileSD: { resourceType: 'StructureDefinition' } as ExtensionValidationContext['profileSD'],
  strictMode: false,
  fhirVersion: 'R4',
  profileUrl: 'https://acme.test/fhir/StructureDefinition/patient',
  getValueAtPath: () => undefined,
};

async function runRules(
  extensionType: 'extension' | 'modifierExtension',
  resolvable: boolean,
  url = 'https://private.acme.test/fhir/StructureDefinition/internal-flag',
) {
  return validateUniversalExtensionRules({
    extension: {
      url,
      valueString: 'x',
    },
    extensionType,
    path: `Patient.${extensionType}[0]`,
    knownUrls: new Set<string>(),
    context,
    visited: new Set<string>(),
    depth: 0,
    maxNestedExtensionDepth: 5,
    resolveExtensionUrl: async () => (resolvable ? 'resolvable' as const : 'unresolvable' as const),
    getDeclaredContexts: async () => null,
    site: {
      resourceType: 'Patient',
      elementPath: 'Patient',
      attachment: 'resource-root' as const,
    },
  });
}

describe('validateUniversalExtensionRules — unresolved URL severity', () => {
  // sqlonfhir-r4 Bundle/26b55f5c: the reference validator has cross-version
  // paths only for the releases of hl7.fhir.xver-extensions#0.1.0.
  it.each(['6.0', '4.3'])('rejects a cross-version extension URL for release %s', async (release) => {
    const url = `http://hl7.org/fhir/${release}/StructureDefinition/extension-Person.deceased[x]`;
    const issues = await runRules('extension', false, url);
    expect(issues.map(issue => [issue.code, issue.severity, issue.message])).toEqual([[
      'profile-extension-url-version-invalid',
      'error',
      `Extension url '${url}' is not valid (invalid Version '${release}')`,
    ]]);
  });

  it('warns when a cross-version extension URL for a covered release has no loaded package', async () => {
    const url = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.gender';
    const issues = await runRules('extension', false, url);
    expect(issues).toEqual([expect.objectContaining({
      code: 'profile-extension-definition-unavailable',
      severity: 'warning',
      path: 'Patient.extension[0]',
      message: expect.stringContaining('hl7.fhir.uv.xver-r5.r4'),
      details: expect.objectContaining({
        checkOutcome: 'unverified',
        validationComplete: false,
        reason: 'extension-package-not-loaded',
        expectedPackage: 'hl7.fhir.uv.xver-r5.r4',
        url,
      }),
    })]);
  });

  it('stays silent when a cross-version extension URL resolves from a loaded package', async () => {
    const issues = await runRules('extension', true, 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.gender');
    expect(issues).toEqual([]);
  });

  it('reports modifier mismatch and unloaded-package warning when a cross-version modifier is used as a plain extension', async () => {
    const url = 'http://hl7.org/fhir/5.0/StructureDefinition/extension-Patient.active';
    const issues = await runRules('extension', false, url);
    expect(issues.map(issue => [issue.code, issue.severity])).toEqual([
      ['profile-extension-modifier-mismatch', 'error'],
      ['profile-extension-definition-unavailable', 'warning'],
    ]);
    expect(issues[0].message).toContain("must not be used as an extension (it's a modifierExtension)");
  });

  it('retains the error while marking an unavailable private extension definition as unverified', async () => {
    const issues = await runRules('extension', false);
    const notFound = issues.filter((i) => i.code === 'profile-extension-not-found');
    expect(notFound).toHaveLength(1);
    expect(notFound[0].severity).toBe('error');
    expect(notFound[0].message).toContain('conformance could not be determined');
    expect(notFound[0].details).toMatchObject({ checkOutcome: 'unverified', validationComplete: false });
  });

  it('rejects an unresolvable registry-domain plain extension URL', async () => {
    const issues = await runRules(
      'extension',
      false,
      'http://hl7.org/fhir/us/cqfmeasures/StructureDefinition/cqfm-populationBasis',
    );
    const notFound = issues.filter((i) => i.code === 'profile-extension-not-found');
    expect(notFound).toHaveLength(1);
    expect(notFound[0].severity).toBe('error');
  });

  it('accepts undefined extensions the reference validator allows', async () => {
    for (const url of [
      'http://dicom.nema.org/resources/ontology/DCM/extension',
      'http://hl7.org/fhir/StructureDefinition/structuredefinition-expression',
    ]) {
      const issues = await runRules('extension', false, url);
      expect(issues.filter((i) => i.code === 'profile-extension-not-found')).toEqual([]);
    }
  });

  it('reports an unknown modifierExtension URL as error', async () => {
    const issues = await runRules('modifierExtension', false);
    const notFound = issues.filter((i) => i.code === 'profile-extension-not-found');
    expect(notFound).toHaveLength(1);
    expect(notFound[0].severity).toBe('error');
    expect(notFound[0].message).toContain('modifier extension');
  });

  it('stays silent for a resolvable extension URL', async () => {
    const issues = await runRules('extension', true);
    expect(
      issues.filter((i) => i.code === 'profile-extension-not-found'),
    ).toHaveLength(0);
  });

  it('accepts a bound Aidbox created-at Meta extension while rejecting unknown Bundle.meta extensions', async () => {
    const aidboxUrl = 'https://fhir.aidbox.app/fhir/StructureDefinition/created-at';
    const unknownUrl = 'https://synderai.example.org/fhir/StructureDefinition/unknown-generator-meta';
    const bundleContext: ExtensionValidationContext = {
      ...context,
      resource: { resourceType: 'Bundle', id: 'b1', type: 'document' },
      profileUrl: 'http://hl7.eu/fhir/eps/StructureDefinition/bundle-eu-eps',
    };
    const metaSite = { resourceType: 'Bundle', elementPath: 'Bundle.meta', attachment: 'element' as const };

    const boundIssues = await validateUniversalExtensionRules({
      extension: { url: aidboxUrl, valueInstant: '2026-01-01T00:00:00Z' },
      extensionType: 'extension',
      path: 'Bundle.meta.extension[0]',
      knownUrls: new Set<string>(),
      context: bundleContext,
      visited: new Set<string>(),
      depth: 0,
      maxNestedExtensionDepth: 5,
      resolveExtensionUrl: async (url) => (url === aidboxUrl ? 'resolvable' : 'unresolvable'),
      getDeclaredContexts: async (url) => (url === aidboxUrl ? [{ type: 'element', expression: 'Meta' }] : null),
      site: metaSite,
    });
    expect(boundIssues).toEqual([]);

    const unknownIssues = await validateUniversalExtensionRules({
      extension: { url: unknownUrl, valueString: 'synderai' },
      extensionType: 'extension',
      path: 'Bundle.meta.extension[0]',
      knownUrls: new Set<string>(),
      context: bundleContext,
      visited: new Set<string>(),
      depth: 0,
      maxNestedExtensionDepth: 5,
      resolveExtensionUrl: async (url) => (url === aidboxUrl ? 'resolvable' : 'unresolvable'),
      getDeclaredContexts: async (url) => (url === aidboxUrl ? [{ type: 'element', expression: 'Meta' }] : null),
      site: metaSite,
    });
    expect(unknownIssues.filter((i) => i.code === 'profile-extension-not-found')).toHaveLength(1);
    expect(unknownIssues[0]).toMatchObject({
      code: 'profile-extension-not-found',
      severity: 'error',
      path: 'Bundle.meta.extension[0]',
    });
  });
});

describe('validateUniversalExtensionRules — definition of an unsliced extension', () => {
  const site = { resourceType: 'Patient', elementPath: 'Patient', attachment: 'resource-root' as const };

  async function run(url: string, knownUrls: Set<string>) {
    const validateAgainstDefinition = vi.fn(async () => []);
    await validateUniversalExtensionRules({
      extension: { url, valueString: 'x' },
      extensionType: 'extension',
      path: 'Patient.extension[0]',
      knownUrls,
      context,
      visited: new Set<string>(),
      depth: 0,
      maxNestedExtensionDepth: 5,
      resolveExtensionUrl: async () => 'resolvable' as const,
      getDeclaredContexts: async () => null,
      validateAgainstDefinition,
      site,
    });
    return validateAgainstDefinition;
  }

  it('checks an extension the profile does not slice against its own definition', async () => {
    const url = 'http://example.org/fhir/StructureDefinition/ext';

    expect(await run(url, new Set())).toHaveBeenCalledWith(expect.objectContaining({ url }), url, 'Patient.extension[0]', 'extension');
  });

  it('leaves extensions the profile slices, and versioned URLs, to the other checks', async () => {
    const url = 'http://example.org/fhir/StructureDefinition/ext';

    expect(await run(url, new Set([url]))).not.toHaveBeenCalled();
    expect(await run(`${url}|1.0.0`, new Set())).not.toHaveBeenCalled();
  });
});
