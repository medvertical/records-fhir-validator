# Validator Package AGENTS.md

Shared repository guidance, invariants, and commands live in [../../AGENTS.md](../../AGENTS.md). Apply these rules when changing `packages/validator/`, `packages/validation-types/`, or OSS export workflows.

## Validator OSS export

The validator source of truth lives in this repository under `packages/validator` and `packages/validation-types`. The Records app consumes it via the workspace/file dependency, not from a checked-out public repo.

Use the sibling directory `../records-fhir-validator-export` only as a working clone of the generated public `medvertical/records-fhir-validator` repository. Do not create or edit `records/records-fhir-validator`; public repo updates should flow through `scripts/oss/export-validator-repo.mjs` and `scripts/oss/sync-public-repo.mjs`.

Export into a separate generated directory outside this checkout. `--force` replaces only empty directories or exports carrying `.records-validator-export`; it refuses Git checkouts and protected source/home paths. The sync script creates its own temporary export and excludes this marker from the public repository.

Tag scheme across monorepo, public repo, and npm — including which scopes are idempotent vs force-moved and how consumers should pin — is in [`docs/reference/oss/tag-naming.md`](../../docs/reference/oss/tag-naming.md). The sync script honours it automatically; manual tag bookkeeping should not happen in the steady state.

Use [the local validator release procedure](../../docs/reference/oss/tag-naming.md#release-flow-today) for npm publication and public synchronization.

Public README evidence and exported reports come from `release/validator-evidence.json`, checked with `npm run oss:evidence:check`. The selection is explicit and SHA-256-pinned; newer files are never selected automatically. Historical measurements remain historical across package version bumps; see [`docs/reference/oss/release-evidence.md`](../../docs/reference/oss/release-evidence.md).

## Validation engine modules & pitfalls

- **`packages/validator/src/`** — pure TS Records Validator package (zero external deps for the hot path). Server code consumes it through `server/services/validation/engine/records-validator-package.ts`; multi-aspect batch validation is the default. Big files to know: `core/validator-engine.ts`, `core/multi-aspect-validate-callback.ts`, `validators/slicing-validator.ts` (NHS-critical, refactored into 4 modules: `slice-utils`, `slice-discriminator-matcher`, `slice-info-extractor`, `slice-types`), `core/executors/structural-executor.ts`.
- `validation-engine-single-aspect.ts` is the single-aspect dispatcher used for targeted re-runs. It and the multi-aspect callback share `resolveStrictnessConfig` from `@records-fhir/validator/strictness` (`packages/validator/src/strictness/strictness-filter.ts`) — use that helper, don't re-roll the strictness cast.
- **Advisor Rules** (`packages/validator/src/advisor/advisor-rules.ts`) — post-validation severity overrides and suppressions. Applied after strictness, before persistence. Supports gematik YAML + Firely QC import formats. Built-in rules normalize canonical URLs (SNOMED, LOINC).
- **Canonical Pinning** (`packages/validator/src/package-resolver/`) — deterministic IG version selection with 4-stage candidate ranking, transitive dependency tree-shaking, and `.records-lock.json` lock file generation.
- **FHIR Schema Converter** (`scripts/quality/fhir-schema/sd-to-fhir-schema.ts`) — StructureDefinition → FHIRSchema converter prototype with nested elements + slicing support.
- **Two-Phase Terminology** (`packages/validator/src/validators/terminology-two-phase-expansion.ts`, driven by `valueset-two-phase-shadow.ts`) — install-time ValueSet expansion with flat lookup at validation time. Disabled by default; shadow mode compares against authoritative resolution. Only explicit `enforce` mode can substitute complete expansion results.
- **Profile resolution has TWO caches**: the profile-resolver's `localCache` (`server/services/validation/engine/profile/resolver/profile-cache.ts`) and the validator package's own `ProfileCache` (`packages/validator/src/cache/profile-cache.ts`). Both register in the invalidation registry (`server/services/validation/engine/profile/profile-cache-invalidation.ts`); clear paths call `clearRegisteredProfileCaches()`. If you add a third cache, register it there — never hand-wire an individual clear path.
- **Beyond those two in-memory caches, profiles also persist in the database** (`structure_definitions`). That layer survives deploys and is consulted before bundled image packages, so changing `BUNDLED_PROFILE_PRESET` or a package pin does not by itself change what resolves. A content-locked deployment (`FHIR_AUTO_DOWNLOAD_PACKAGES=false`) puts image packages first; anywhere else the cached entry wins and has to be replaced via `POST /api/profiles/clear-cache`.
- **Canonicals a profile references resolve in that profile's package context.** Base definitions, slice type profiles, extension definitions and target profiles go through `StructureDefinitionLoader.loadReferencedProfile` (`referencedProfileUrl` where the canonical is handed on), or `pinProfileReference` ahead of a URL-keyed cache, which version them to the release the referencing profile's package dependency closure ships (`packages/validator/src/core/profile-reference-pins.ts`). A nested extension's referencing profile is the extension definition declaring its slice. A new call site passing a bare canonical to `loadProfile` gets the newest installed release instead, and a cache keyed by the unpinned URL mixes releases. Only profiles read from a package store carry the provenance; host- and DB-served profiles resolve their references unpinned.
- **Changelog:** validator changes need a note under `## [Unreleased]` in `packages/validator/CHANGELOG.md` or a `changelog.d/<category>-<slug>.md` fragment. `npm run changelog:assemble` folds fragments into the release notes.
