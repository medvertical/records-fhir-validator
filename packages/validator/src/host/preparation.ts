import { stableStringify } from '@records-fhir/validation-types';
import { createHash } from 'node:crypto';
import { definitionAuthority, definitionReferences, definitionSourceIdentity, MAX_DEFINITION_BYTES } from '../core/prepared-profile-definitions.js';
import type { StructureDefinition } from '../core/structure-definition-types.js';
import { recordElementTypeProfileSource, recordElementTypeTargetProfileSource, recordProfilePackageProvenance, withPinnedCanonicalSource, type ProfileIdentity } from '../package/canonical-pin-context.js';
import { parsePackageDirName } from '../package/canonical-pin-store.js';
import { getProfileSourceCaptureScope } from '../persistence/profile-source.js';
import { isRejectedCodeSystemDisplayResult, isVerifiedCodeSystemResult, rejectedCodeSystemDisplayResult, verifiedCodeSystemResult, type CodeSystemValidationResult } from '../validators/code-system-validation-evidence.js';
import { TerminologyApiClient } from '../validators/terminology-api-client.js';
import { withoutTerminologyApiHost, type TerminologyApiHost, type TerminologyApiMethod, type TerminologyApiRequest } from '../validators/terminology-valueset-validate-code-request.js';
import { ValueSetCache } from '../validators/valueset-cache.js';

/** Issued package and element origins are not part of FHIR JSON or structured clone. */
export function captureProfileTransferAuthority(value: unknown): string | undefined {
  if (!isProfile(value)) return undefined;
  const authority = definitionAuthority(value);
  if (authority === undefined) throw new Error('Unsupported profile transfer authority');
  return authority;
}

/** Accept only a trusted host channel's sidecar, never fields from a submitted FHIR resource. */
export function restoreProfileTransferAuthority(value: unknown, authority: string): void {
  if (!isProfile(value) || authority.length > MAX_DEFINITION_BYTES) throw new Error('Invalid profile transfer authority');
  const origins: unknown = JSON.parse(authority);
  const references = definitionReferences(value);
  if (!Array.isArray(origins) || !references || origins.length !== references.length + 1) {
    throw new Error('Invalid profile transfer authority');
  }
  restoreSource(origins[0], value);
  for (const [index, type] of references.entries()) {
    const pair: unknown = origins[index + 1];
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error('Invalid profile reference authority');
    const profile = restoreSource(pair[0]);
    const target = restoreSource(pair[1]);
    if (profile) recordElementTypeProfileSource(type, profile);
    if (target) recordElementTypeTargetProfileSource(type, target);
  }
  if (definitionAuthority(value) !== authority) throw new Error('Profile transfer authority mismatch');
}

/** Snapshot lookups also carry a parent identity without a complete StructureDefinition. */
export function captureProfileReferenceAuthority(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return JSON.stringify(definitionSourceIdentity(value as ProfileIdentity));
}

export function restoreProfileReferenceAuthority(value: unknown, authority: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || authority.length > MAX_DEFINITION_BYTES) {
    throw new Error('Invalid profile reference authority');
  }
  restoreSource(JSON.parse(authority), value as ProfileIdentity);
  if (captureProfileReferenceAuthority(value) !== authority) throw new Error('Profile reference authority mismatch');
}

function restoreSource(encoded: unknown, profile?: ProfileIdentity): ProfileIdentity | undefined {
  if (encoded === null) return undefined;
  if (!Array.isArray(encoded) || encoded.length !== 4) throw new Error('Invalid profile origin');
  const [url, version, packageRef, directory] = encoded;
  if ((url !== null && (typeof url !== 'string' || url.length > 8_192))
    || (version !== null && (typeof version !== 'string' || version.length > 1_024))
    || (directory !== null && typeof directory !== 'string')) throw new Error('Invalid profile origin');
  if (profile && ((profile.url ?? null) !== url || (profile.version ?? null) !== version)) {
    throw new Error('Profile transfer identity mismatch');
  }
  const source = profile ?? { url: url ?? undefined, version: version ?? undefined };
  if (packageRef !== null) {
    if (!packageRef || typeof packageRef !== 'object' || typeof packageRef.name !== 'string'
      || typeof packageRef.version !== 'string') throw new Error('Invalid profile package origin');
    const name = `${packageRef.name}#${packageRef.version}`;
    const parsed = parsePackageDirName(name);
    if (!parsed || parsed.name !== packageRef.name || parsed.version !== packageRef.version) throw new Error('Invalid profile package origin');
    recordProfilePackageProvenance(source, name, directory ?? undefined);
  } else if (directory !== null) throw new Error('Unowned profile package directory');
  return source;
}

function isProfile(value: unknown): value is StructureDefinition {
  return !!value && typeof value === 'object'
    && Object.getOwnPropertyDescriptor(value, 'resourceType')?.value === 'StructureDefinition';
}

/**
 * Verified local definition preparation for host embeddings.
 *
 * The host must accept results only after the enclosing basis has been
 * verified. Leases belong to that operation; metadata ownership alone does
 * not attest the source that selected a definition.
 */
export { withPackageCatalogPreparation, currentPreparedPackageBasis } from '../core/package-catalog-preparation.js';
export { PreparedProfileDefinitions, leasePreparedProfileDefinition } from '../core/prepared-profile-definitions.js';
export { shouldPrepareProfileBatch } from '../core/profile-loader-utils.js';
export { prepareInstalledProfileMetadata } from '../package/prepared-profile-artifact.js';
export { preparePackageCanonicalIndex } from '../validators/valueset-package-canonical-index.js';
export { getProfileSourceCaptureScope } from '../persistence/profile-source.js';
export { prepareDecodedCodeSystem } from '../validators/valueset-package-search.js';
export {
  TERMINOLOGY_OPERATION_CACHE_FILENAME,
  clearPersistentTerminologyOperationCache,
  configurePersistentTerminologyOperationCache,
  flushPersistentTerminologyOperationCache,
} from '../validators/terminology-operation-cache.js';

export { withTerminologyApiHost } from '../validators/terminology-valueset-validate-code-request.js';
export type { TerminologyApiHost, TerminologyApiMethod, TerminologyApiRequest, TerminologyApiResult } from '../validators/terminology-valueset-validate-code-request.js';

/** One host owns remote operation state across CPU workers; metadata scopes never share clients. */
export function createTerminologyApiHost(): TerminologyApiHost & { clear(organizationId?: number): void } {
  const clients = new Map<string, { api: TerminologyApiClient; cache: ValueSetCache; organizationId?: number }>();
  let source = getProfileSourceCaptureScope();
  const methods = new Set<TerminologyApiMethod>(['expandValueSet', 'expandValueSetResource', 'expandValueSetWithProvenance',
    'validateCode', 'validateCodeAttempt', 'validateCodeInCodeSystem', 'subsumes', 'isValueSetNotResolvable']);
  return {
    clear(organizationId) {
      if (organizationId === undefined) clients.clear();
      else for (const [key, client] of clients) if (client.organizationId === organizationId) clients.delete(key);
    },
    execute<M extends TerminologyApiMethod>(request: TerminologyApiRequest<M>): ReturnType<TerminologyApiClient[M]> {
      if (!methods.has(request.method)) throw new Error('Unsupported terminology operation');
      if (source !== getProfileSourceCaptureScope()) { clients.clear(); source = getProfileSourceCaptureScope(); }
      const key = createHash('sha256').update(stableStringify([request.config, request.context])).digest('hex');
      let client = clients.get(key);
      if (!client) {
        if (clients.size >= 32) clients.delete(clients.keys().next().value!);
        const cache = new ValueSetCache();
        client = { cache, api: new TerminologyApiClient(request.config, cache), organizationId: request.context?.organizationId };
        clients.set(key, client);
      }
      const { cache, api } = client;
      return cache.sourceContexts.runWith(request.context,
        () => withPinnedCanonicalSource(request.canonicalPin,
          () => withoutTerminologyApiHost(() => Reflect.apply(api[request.method], api, request.args)))) as ReturnType<TerminologyApiClient[M]>;
    },
  };
}

export interface TerminologyResultAuthority { verified: boolean; rejectedDisplay: boolean }

/** Preserve parser-issued evidence through a trusted host channel; JSON fields cannot establish it. */
export function captureTerminologyResultAuthority(result: CodeSystemValidationResult): TerminologyResultAuthority {
  return { verified: isVerifiedCodeSystemResult(result), rejectedDisplay: isRejectedCodeSystemDisplayResult(result) };
}

export function restoreTerminologyResultAuthority(result: unknown, authority: TerminologyResultAuthority): void {
  if (!result || typeof result !== 'object' || !('valid' in result) || typeof result.valid !== 'boolean'
    || typeof authority.verified !== 'boolean' || typeof authority.rejectedDisplay !== 'boolean') {
    throw new Error('Invalid terminology result authority');
  }
  const outcome = result as CodeSystemValidationResult;
  if (authority.verified) verifiedCodeSystemResult(outcome);
  if (authority.rejectedDisplay) rejectedCodeSystemDisplayResult(outcome);
}
