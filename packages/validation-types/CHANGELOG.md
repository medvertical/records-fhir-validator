# Changelog

All notable changes to `@records-fhir/validation-types` are documented
in this file. Format follows [Keep a
Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This package ships in lockstep with `@records-fhir/validator`; cross-
package changes are noted in that package's CHANGELOG. This file
captures changes that affect type-package consumers directly.

## [0.6.2] — 2026-12-28

Ships with `@records-fhir/validator` 0.17.0.

### Changed

- Rebuild emitted declarations and source maps with TypeScript 7.1.2 (`@typescript/native`) for clean publish-parity alignment alongside `@records-fhir/validator@0.17.0`.

## [0.6.1] — 2026-12-23

Ships with `@records-fhir/validator` 0.16.5.

### Fixed

- Guard aspect-alias, HAPI message-ID, and fix-suggestion lookups against prototype keys (`Object.hasOwn` / unsafe key filtering in `validation/aspect-aliases.ts`, `validation/hapi-message-id-map.ts`, `fix-suggestions.ts`).
- Include terminology server capability metadata in normalized settings cache projections (`validation/settings-cache-projection.ts`, `validation/settings-core-schema.ts`).

## [0.6.0] — 2026-12-16

Ships with `@records-fhir/validator` 0.16.0 (`0.5.0` shipped alongside `@records-fhir/validator` 0.15.0).

### Added

- Add `./validation/hapi-message-id-map` public subpath export (`validation/hapi-message-id-map.ts`) mapping HL7/HAPI validation message IDs to canonical Records issue codes for conformance alignment.

## [0.4.0] — 2026-12-06

Ships with `@records-fhir/validator` 0.14.0 (WP-REC-75 final removal of remaining Records-platform DTOs, curated presets, and deprecated `ValidationSettings` aliases).

### Changed

- Keep `normalizeCanonicalPath` and `normalizeMessageText` as neutral engine helpers in `validation/text-normalization.ts` (re-exported from package root).
- Align `VALIDATION_CONFIGS` (`STRICT`, `BALANCED`, `FAST`) aspect engines to `'records'` / `'fhirpath'` / `'custom'` instead of legacy `'schema'` / `'hapi'` / `'server'` defaults.

### Removed

- **Breaking (platform-only DTOs & curated presets moved to Records `shared/validation/`):** Removed `dtos.ts` (`ValidationResultPerAspectDTO`, `AggregatedValidationResult`, `ValidationMessageGroupDTO`, `ResourceMessagesDTO`, `ValidationSettingsSnapshot`, `computeValidationScore`, `aggregateAspectScores`), `results.ts` (`ValidationResult`, `ValidationAspectResult`, `EnhancedValidationSummary`, `ValidationProgress`, `ValidationRunSummary`, `ValidationMetrics`), `finding-source.ts`, `issue-summary.ts`, `structural-engines.ts` (and `./validation/structural-engines` subpath), `ValidationStatus` / `ValidationAction` enums, `bundled-profile-plan.ts`, and MII/EHDS program presets (`MII_2026_*`, `HL7_EU_EHDS_2026_*`, `createMii2026ValidationSettings`, `createEhds2026ValidationSettings`). Neutral `FHIR_CORE_*` package pins remain in `@records-fhir/validation-types`.
- **Breaking (deprecated aliases removed):** Removed `ValidationSettings`, `ValidationSettingsUpdate`, `PublicValidationSettings`, `ValidationSettingsSchema`, `ValidationSettingsUpdateSchema`, `PackageDownloadConfigSchema`, `parseSettings`, `safeParseSettings`, `parseSettingsUpdate`, `safeParseSettingsUpdate`, `DEFAULT_VALIDATION_SETTINGS_R4` / `R5`, `createDefaultValidationSettings`, `getDefaultValidationSettings*`, `buildSecretFreeValidationSettingsCacheProjection`, `buildNormalizedAspectProjection`, and `buildNormalizedPackageDownloadProjection`. Use the explicit `Engine*` equivalents.

## [0.3.0] — 2026-12-03

Ships with `@records-fhir/validator` 0.13.0 (`0.2.7` shipped with `@records-fhir/validator` 0.12.0; contains pre-`1.0` breaking cleanup moving platform-only modules out of the OSS package).

### Changed

- **Split `EngineValidationSettings` vs platform `ValidationSettings`:** Core validation schemas (`EngineValidationSettingsSchema`, `EngineValidationSettings`, `EngineValidationSettingsUpdate`, `DEFAULT_ENGINE_VALIDATION_SETTINGS_R4` / `R5`, `createMii2026ValidationSettings`, `createEhds2026ValidationSettings`) now model only engine-relevant settings (`ENGINE_VALIDATION_ASPECTS` excluding `'anomaly'`). Deprecated `ValidationSettings` / `ValidationSettingsUpdate` aliases remain temporarily on `EngineValidationSettings`.
- Removed platform-only UI/ops/HAPI/workspace fields (`listViewPollingInterval`, `autoRevalidateAfterEdit`, `autoRevalidateOnVersionChange`, `performance.enableDeltaSearch`, `hapiConfig`, `aspects.anomaly`, and `packageDownload.{workspaceModules, rootPackagePins, serverBindings, workspaceTemplates}`) from the OSS package; Records platform consumers should import them from `@shared/validation-settings`.
- Retained `./validation/finding-verification` and `./workflows/fsh-project-review` as shared `@records-fhir/cli` wire contracts.

### Removed

- **Breaking (platform-only modules moved out of OSS types):** Removed quality/DQA, evaluation, `run-snapshot`, `resource-validation-eligibility`, `workspace-modules`, and dead metric modules from `@records-fhir/validation-types`, along with the `./validation/quality-assessment` and `./validation/quality-document-assertion` subpath exports. Records platform code imports these contracts from `shared/`.

## [0.2.6] — 2026-11-25

Ships with `@records-fhir/validator` 0.11.0 and `@records-fhir/cli` 0.2.0,
consolidating type and schema additions prepared across `0.2.1` through `0.2.6`
since `0.2.0`.

### Added

- Add `validation/terminology-binding-evidence` schemas and result fields to
  record non-clinical ValueSet binding CodeSystem edition provenance across
  live terminology responses, frozen R4 snapshots, and run comparisons.
- Add the EU imaging document population and bounded supplementary document
  assertions for current EHDS quality programs. Existing assertion identities
  and program versions remain supported.

### Changed

- Extend `ValidationSettingsSchema` with `validationCopy.omittedMetaExtensionUrls`
  for explicit transient validation-copy metadata normalization, plus version-specific
  advisor/terminology rule contracts (`terminology-settings-schema` updates).
- Add the optional `workflows/fsh-project-review` metadata contract for completed
  local FSH reports and occurrence-preserving comparisons. No workspace settings,
  compiler or app runtime is included.

## [0.2.0] — 2026-11-14

Released with `@records-fhir/validator` 0.10.1.

### Changed

- Add optional, bounded `packageDownload.serverBindings` for exact SHA-256-pinned
  profile package contexts on one server. Workspace defaults and unbound servers
  retain their existing package selection.

- Add explicit DQA assessment contracts through the dedicated
  `validation/quality-assessment` entry point. New V2 program manifests require
  a declared observation, predicate or threshold basis. Metric outcomes now
  include `observation`; consumers with exhaustive outcome handling must update.
  Historical manifests and evidence retain their legacy interpretation. New
  metadata-only records separate assessment coverage and pre-advisory impact.

- Breaking schema-library boundary: runtime schemas now use the patched Zod
  4.6.7 API. Consumers composing these schemas must use Zod 4. Sparse settings
  updates, atomic replacement lists and terminology health defaults retain
  their existing wire semantics.

## [0.1.14] — 2026-10-11

### Added

- Shared DQA program, policy, rule, observation and evaluation contracts with
  explicit coverage, non-evaluation and immutable provenance.
- Optional profile and EU laboratory document population selection; missing
  membership policies and bounded structured/primitive observations retain
  the defaults and hashes of existing manifests.
- Run-only quality selections, independent FHIR/DQA execution modes and bounded
  original-CQL preflight/worker contracts.
- Metadata-only source input receipts, single-resource source ownership and
  explicit reference namespace and validation-unit deduplication contracts.

### Fixed

- Use Termbox's explicit R4 endpoint in the default R4 server entry. Existing
  saved configurations retain their selected endpoint.

## [0.1.13] — 2026-10-05

### Fixed

- Classify `terminology-coding-missing-system` as a verified resource finding
  with high confidence, without mistaking its message for a terminology outage.

### Added

- Dedicated `validation/finding-verification` schemas and types for read-only
  run finding verification and repository-based GitHub issue manifests.
- Add validated, request-scoped `defaultCodeSystemVersions` terminology settings for explicit edition selection without changing Coding versions.

## [0.1.12] — 2026-09-22

### Changed

- Build with native NodeNext resolution and explicit ESM import specifiers.
  Public runtime and declaration exports load without a post-build rewrite;
  all seven entrypoints remain compatible with Node and TypeScript consumers.

## [0.1.10] — 2026-09-01

Compatibility hotfix for consumers of `@records-fhir/validator` 0.6.2.

### Fixed

- Exported `./validation/structural-engines` as an explicit ESM and type
  subpath so packaged Node.js consumers can resolve the structural-engine
  runtime contract.

## [0.1.9] — 2026-08-25

Released alongside `@records-fhir/validator` 0.6.2.

### Surface

- Added optional `TerminologyServer.snomedEditions` module identifiers to the
  public settings type and Zod schema. The default SNOMED server advertises the
  International Edition module (`900000000000207008`), allowing consumers to
  configure deterministic national-edition routing without a breaking settings
  migration.

## [0.1.8] — 2026-08-24

Released alongside `@records-fhir/validator` 0.6.1.

### Surface

- `string-whitespace-padding` no longer carries a patch template. The
  trimmed value is deliberately absent from validator 0.6.1's issue
  details — a padded `Patient.name.family` is clinical content — so the
  template could no longer resolve, and `resolvePatch` returned `null`
  for it. Removing it makes the catalog say what the validator does.
  Consumers that read `suggestion.patch` directly should treat its
  absence as "trim locally"; the `fix` and `example` text is unchanged.

## [0.1.7] — 2026-08-19

Released alongside `@records-fhir/validator` 0.6.0. Documented
retroactively — the version shipped without an entry here.

### Surface

- Added fix-suggestion catalog entries for the checks introduced in
  validator 0.6.0: `attachment-att1-violation`, `attachment-no-content`,
  `narrative-txt2-violation`, `date-year-implausible`,
  `string-whitespace-padding`, `decimal-value-out-of-range`, and
  `language-code-invalid`.

## [0.1.6] — 2026-07-23

Released alongside `@records-fhir/validator` 0.5.0.

### Surface

- Added `code-inferred` to `ProfileApplicationSource` so consumers can
  distinguish FHIR-implied Observation profile selection from explicit,
  resource-declared, imposed-policy, and base-fallback application.

## [0.1.5] — 2026-06-23

Released alongside `@records-fhir/validator` 0.1.14.

### Surface

- Published the issue-identity helper exports, including
  `computeValidationIssueId`, required by the validator runtime and CLI.

## [0.1.4] — 2026-05-28

Released alongside `@records-fhir/validator` 0.1.10.

### Surface

- Normalized profile source settings and defaults used by the validator runtime
  and UI settings snapshots.
- Kept the current EPS preview package visible in the default package source
  set while preserving the canonical xTeHR reference.
- Updated schema coverage so downstream consumers can validate the same
  settings shape used by the restored HL7 and MII parity gates.

## [0.1.3] — 2026-05-26

Released alongside `@records-fhir/validator` 0.1.9.

### Fixes

- Added explicit package exports for `/fix-suggestions` and selected
  `/validation/*` subpaths so downstream package builds can resolve the
  documented public type entry points.

## [0.1.2] — 2026-05-18

Released alongside `@records-fhir/validator` 0.1.7.

### Surface

- Added optional `performance.enableDeltaSearch` to `ValidationSettings`.
- Included `enableDeltaSearch: true` in the R4/R5 default validation settings
  and the default performance settings helper.
- Extended the Zod validation settings schema to accept
  `performance.enableDeltaSearch`.

## [0.1.1] — 2026-05-04

Released alongside `@records-fhir/validator` 0.1.2. Not yet published
to npm pending the license decision.

### Deprecations

- The legacy `validation-settings.ts` facade is now annotated
  `@deprecated`. IDEs and TypeScript will surface the deprecation
  on import. The canonical entry points are
  `@records-fhir/validation-types` (root) and the explicit subpaths
  (`/validation-settings`, `/fix-suggestions`, `/validation/aspect-enums`,
  etc.). The facade re-exports the same types and will be removed in
  a future major version.

### Surface

- All exports remain stable. Subpath exports are listed in
  `package.json#exports`; deep imports outside that allow-list are
  considered internal and may move without notice.

## [0.1.0] — Initial public release

First public release. Pure-types boundary for the
`@records-fhir/validator` runtime — no runtime code, no DB coupling.
Ships:

- `ValidationIssue`, `ValidationResult`, `ValidationSettings`
- Aspect / severity / strictness enums
- `AdvisorRule`, `AdvisorRuleMatch`, `AdvisorRuleTransform`
- `FixSuggestion`, `FixPatch` and the catalog
- DTOs for run/baseline/delta/release/dataset evidence reports
- `MII_2026_PACKAGE_SET` and the MII terminology-mode enum
