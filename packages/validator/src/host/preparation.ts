/**
 * Verified local definition preparation for host embeddings.
 *
 * The host must accept results only after the enclosing basis has been
 * verified. Leases belong to that operation; metadata ownership alone does
 * not attest the source that selected a definition.
 */
export { withPackageCatalogPreparation, currentPreparedPackageBasis } from '../core/package-catalog-preparation.js';
export { PreparedProfileDefinitions, leasePreparedProfileDefinition } from '../core/prepared-profile-definitions.js';
export { shouldPrepareProfileBatch } from '../core/batch-resource-planning.js';
export { prepareInstalledProfileMetadata } from '../package/prepared-profile-artifact.js';
export { preparePackageCanonicalIndex } from '../validators/valueset-package-canonical-index.js';
export { getProfileSourceCaptureScope } from '../persistence/profile-source.js';
export { prepareDecodedCodeSystem } from '../validators/immutable-code-system-metadata.js';
export { captureProfileTransferAuthority, restoreProfileTransferAuthority,
  captureProfileReferenceAuthority, restoreProfileReferenceAuthority } from './profile-transfer.js';
