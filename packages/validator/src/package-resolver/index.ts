export { pinCanonicals } from './canonical-pinner.js';
export { treeShake, extractOutgoingRefs, type CanonicalGraph } from './canonical-pinner.js';
export { generateLockFile, lockFileHash } from './canonical-pinner.js';
export { detectVersionAlgorithm, compareVersions, selectHighestVersion } from './canonical-pinner.js';
export {
  collectCanonicalCandidates,
  type CollectorOptions,
  type CollectorResult,
} from './canonical-pinner.js';
export {
  MAX_PACKAGE_CLOSURE_SIZE,
  resolveTransitivePackageClosure,
  writePackageClosureLockfile,
  type PackageClosureLockfile,
  type PackageDependencyClosureOptions,
  type PackageDependencyClosureResult,
  type ResolvedPackageClosureEntry,
} from './package-closure-lock.js';
export type {
  PinnedCanonical,
  CanonicalCandidate,
  LockFile,
  PinOverride,
  PinOverrideAction,
  VersionAlgorithm,
} from './canonical-pinner.js';
