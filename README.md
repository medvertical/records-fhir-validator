
<p>
  <a href="https://validator.records.medvertical.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/medvertical/records-fhir-validator/main/assets/records-signet-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/medvertical/records-fhir-validator/main/assets/records-signet-light.svg" />
      <img src="https://raw.githubusercontent.com/medvertical/records-fhir-validator/main/assets/records-signet-light.svg" alt="Records FHIR Validator" width="44" height="44" />
    </picture>
  </a>
</p>

# Records FHIR Validator

Pure TypeScript FHIR validator for CI pipelines, GitHub Actions, and
standalone Node.js use. Its CLI accepts FHIR JSON, XML, and NDJSON and validates
the normalized resources against
StructureDefinitions, FHIRPath invariants, terminology bindings, references,
slicing, extensions, Bundle rules, metadata, and optional custom rules without
requiring a JVM, database, or Records server.

Use your own FHIR [terminology server](#terminology-servers) from the CLI,
GitHub Action, or Node.js SDK. The SDK also supports authentication and multiple servers.

[![npm](https://img.shields.io/npm/v/@records-fhir/validator)](https://www.npmjs.com/package/@records-fhir/validator)
[![CI](https://github.com/medvertical/records-fhir-validator/actions/workflows/ci.yml/badge.svg)](https://github.com/medvertical/records-fhir-validator/actions/workflows/ci.yml)
[![FHIR](https://img.shields.io/badge/FHIR-R4%20%7C%20R4B%20%7C%20R5%20%7C%20R6-blue)](#fhir-version-support)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)
[![R4 acceptance](https://img.shields.io/badge/R4%20acceptance-530%2F530-brightgreen)](#current-candidate-release-acceptance)
[![MII clean](https://img.shields.io/badge/MII%20clean-441%2F441-brightgreen)](#current-candidate-release-acceptance)

<p>
  <a href="https://validator.records.medvertical.com">
    <img src="https://raw.githubusercontent.com/medvertical/records-fhir-validator/main/assets/validator-preview.png" alt="Records FHIR Validator live in the browser at validator.records.medvertical.com showing synthetic FHIR Patient JSON and structured validation findings" width="840" />
  </a>
</p>

## Documentation, Online Validator & Related Tools

- **Documentation, benchmarks & coverage:** [medvertical.com/validator](https://medvertical.com/validator) · [FHIR validators compared](https://medvertical.com/compare/fhir-validators)
- **Free online FHIR validator (browser UI, zero account, no PHI stored):** [validator.records.medvertical.com](https://validator.records.medvertical.com)
- **Free browser-local FHIR utilities (zero uploads):** [FHIR XML ⇄ JSON Converter](https://validator.records.medvertical.com/xml-to-json) · [FHIRPath Tester & Playground (R4/R5)](https://validator.records.medvertical.com/fhirpath) · [FHIR JSON & Bundle Viewer](https://validator.records.medvertical.com/viewer)
- **Public FHIR test servers & guides:** [21 Public FHIR Test Servers](https://medvertical.com/fhir-test-servers) · [SQL-on-FHIR v2 Guide](https://medvertical.com/sql-on-fhir) · [HL7 FHIR Data Quality Guide](https://medvertical.com/fhir-data-quality)
- **Free stateless HTTP `$validate` API (synthetic payloads, zero persistence):** `POST https://validator.records.medvertical.com/api/public-validator/fhir/$validate?fhirVersion=R4` ([OpenAPI 3.1](https://validator.records.medvertical.com/openapi.json) · [IG catalog](https://validator.records.medvertical.com/api/public-validator/catalog))
- **TypeScript embedding guide:** [medvertical.com/developers/validator](https://medvertical.com/developers/validator)
- **CLI & CI/CD quality gates (`@records-fhir/cli`):** [medvertical.com/developers/cli](https://medvertical.com/developers/cli)
- **Continuous FHIR server monitoring, DQA & EHDS/CMS audit evidence:** [MedVertical Records](https://medvertical.com/records) ([EHDS](https://medvertical.com/ehds) · [Germany ISiK/MII](https://medvertical.com/germany) · [CMS-0057-F](https://medvertical.com/cms-readiness))

## Quick Start

### GitHub Action

Pin both the Action release and the npm validator version used by CI:

```yaml
name: Validate FHIR

on:
  pull_request:
  push:
    branches: [main]

jobs:
  fhir:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: medvertical/records-fhir-validator@v0.16.5
        with:
          validator-version: '0.16.5'
          paths: |
            examples/**/*.json
            test/fixtures/**/*.json
          fhir-version: R4
          fail-on: error
```

The same two pins apply when validating against a specific profile:

```yaml
- uses: medvertical/records-fhir-validator@v0.16.5
  with:
    validator-version: '0.16.5'
    paths: resources/**/*.json
    profile-url: http://hl7.org/fhir/StructureDefinition/Patient
    fhir-version: R4
    fail-on: error
```

The Action installs the validator from npm independently of its own Git ref.
Omitting `validator-version` selects `latest`, even with an exact Action
tag or commit SHA. Use an exact npm version, without `^` or `~`.

Action pinning (always pair a fixed Action ref with an exact `validator-version`):

| Goal | Pin in `uses:` | Notes |
|---|---|---|
| Latest stable in current major | `medvertical/records-fhir-validator@v0` | Floating tag, force-moved on stable releases only |
| Exact released version | `medvertical/records-fhir-validator@v0.16.5` | Immutable consumer tag |
| Fixed Action source | `medvertical/records-fhir-validator@<commit-sha>` | Full commit SHA; npm version still needs its own pin |

The floating major tag is an explicit opt-in to Action updates. These two pins
fix the selected Action and validator releases; they do not lock transitive npm
dependencies, runner images, FHIR packages, or terminology services.

The `validator-v<semver>` tag is the npm mirror/release-page tag. Use
`v<semver>` or a commit SHA for GitHub Action pins.

### npm Package

`@records-fhir/validator` requires **Node.js 22.0 or later** and uses Node's native `fetch` (no `axios` runtime dependency). Add the following to your application's root `package.json` before installing to pin the patched CSV parser in the UCUM dependency (the exported repository also keeps the workspace override entry for legacy lock compatibility).
[CSV parser advisory](https://github.com/advisories/GHSA-8cw4-87c7-c6xx) ·
[Redirect handler advisory](https://github.com/advisories/GHSA-mrwp-f3q8-3g9p)
The exported repository includes this override. npm does not inherit a library's
overrides into a consuming application; consumers must set it at their root.
Existing consumer locks can also retain an affected transitive js-yaml version.
Follow the [dependency refresh guidance](./packages/validator/SECURITY.md#dependency-checks-for-080--6-october-2026)
within the dependency's existing range.

```json
{
  "overrides": {
    "@lhncbc/ucum-lhc": {
      "csv-parse": "7.0.2"
    },
    "follow-redirects": "1.16.2"
  }
}
```

```sh
npm install @records-fhir/validator@0.16.5 @records-fhir/validation-types@0.6.1
```

Run the CLI against one file, a folder, or stdin:

```sh
npx --no-install records-fhir-validator ./patient.json
npx --no-install records-fhir-validator ./fixtures --fail-on=warning
npx --no-install records-fhir-validator ./patient.json --format=json
npx --no-install records-fhir-validator ./fixtures --format=sarif --output results.sarif
npx --no-install records-fhir-validator ./patient.json --format=operation-outcome
cat ./patient.json | npx --no-install records-fhir-validator --stdin --format=json
npx --no-install records-fhir-validator ./fixtures --lockfile .records-lock.json --advisor ./advisor.json
```

Useful CLI options:

| Option | Default | Purpose |
|---|---|---|
| `--profile-url <url>` | declared or FHIR-implied profiles, then the base profile | Override profile selection with one canonical profile for every resource. |
| `--tx-server <url>` | unset | Consult this FHIR terminology server when local evidence is insufficient. |
| `--package-cache <path>` | Default package sources | Use only this local FHIR package cache. |
| `--ig <id#version>` | unset | Pin an installed IG package version. Repeatable. |
| `--lockfile <file>` | unset | Load pinned IG package versions from a `.records-lock.json` file. |
| `--advisor <file>` | unset | Apply advisor/suppression rules (native JSON, HL7 `advisor.json`, Firely QC, gematik JSON). |
| `--pack <file>` | unset | Apply a `CompiledValidationPack` JSON file (policy, pins, message transforms). |
| `--stdin` / `-` | off | Read a single FHIR JSON or XML resource from stdin. |
| `--offline` | off | Disable package downloads and remote terminology. |
| `--workers <1-16>` | auto | Control parallel worker threads for multi-file folder runs. |
| `--fhir-version R4\|R4B\|R5\|R6` | `R4` | Select the public FHIR version. |
| `--fail-on error\|warning\|none` | `error` | Control the process exit threshold. |
| `--format text\|json\|sarif\|operation-outcome` | `text` | Print `file:line:col` text lines, JSON, SARIF 2.1.0, or FHIR `OperationOutcome`. |
| `--output <file>` | stdout | Write validation output to a file. Parent directories are created. |
| `--summary-only` | off | Omit per-issue output and print only aggregate counts. |
| `--include <glob>` | JSON, XML, and NDJSON globs | Include matching FHIR input files when walking folders. Repeatable or comma-separated. |
| `--exclude <glob>` | none | Exclude matching FHIR input files when walking folders. Repeatable or comma-separated. |

CLI exit codes:

| Code | Meaning |
|---:|---|
| `0` | Validation completed and did not meet the `--fail-on` threshold. |
| `1` | Validation completed and met the `--fail-on` threshold. |
| `2` | Invalid CLI input, unreadable paths, no matched FHIR input files, or output write failure. |

Validate a resource from Node.js:

```ts
import { recordsValidator } from '@records-fhir/validator';

const issues = await recordsValidator.validateRequest({
  resource: { resourceType: 'Patient', id: 'example' },
  profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
  fhirVersion: 'R4',
});
```

Supply the exact FHIR Core and implementation-guide packages required by your inputs through the package APIs. Standalone use does not imply offline use: package downloads are enabled by default. For controlled offline validation, configure local package directories and version pins, disable downloads in the validator and request settings, and configure local terminology separately. Missing or incomplete content remains unverifiable.

The default public export excludes bundled third-party IG artifacts until their upstream licenses and notices have been reviewed; installing the validator alone does not provide every profile or complete terminology content. Configure an ISO 4217 CodeSystem or a terminology server with currency coverage to validate currency membership.

## Terminology Servers

From version 0.10.6, the CLI and GitHub Action accept an HTTP(S) FHIR base URL
and use local terminology evidence first.

```sh
npx --no-install records-fhir-validator ./fixtures --tx-server https://terminology.example.org/fhir
```

Set `tx-server: https://terminology.example.org/fhir` in the GitHub Action's
`with` inputs. Include the FHIR version path when the endpoint requires one.

In the SDK, configure the server before calling `validateRequest()`.

```ts
import { recordsValidator } from '@records-fhir/validator';
await recordsValidator.configureTerminologyResolution({
  strategy: 'local-first',
  serverUrl: 'https://terminology.example.org/fhir',
  reportUnverifiedBindings: true,
  strictUnverifiedRequiredBindings: true,
});
```

The SDK supports authenticated endpoints and routing across multiple servers.
When supplying request `settings`, set `terminologyServers` and
`terminologyResolution` there. See the
[terminology configuration guide](./packages/validator/README.md#terminology-servers)
for authentication examples, request settings and offline use.

## Output Shape

The validator emits structured issues that are intended for CI annotations,
database storage, and UI display:

```json
{
  "severity": "warning",
  "code": "terminology-binding-preferred",
  "path": "Patient.gender",
  "message": "Code is outside the preferred value set.",
  "sourceLocation": {
    "line": 4,
    "column": 13,
    "endLine": 4,
    "endColumn": 21,
    "offset": 62
  }
}
```

The CLI text mode prints one issue per line with `file:line:col` locations and exits according to `--fail-on`. JSON mode returns `{ summary, results }`, where each result includes `file`, `resourceType`, `profileUrl`, and `issues`. With `--summary-only`, JSON mode returns only `{ summary }`. Use `--format=sarif` for SARIF 2.1.0 (GitHub Code Scanning) or `--format=operation-outcome` for standard FHIR `OperationOutcome` output.

## What Is Included

- `@records-fhir/validator` 0.16.5 - Apache-2.0 validation engine.
- `@records-fhir/validation-types` 0.6.1 - Apache-2.0 validation-domain types.
- Composite GitHub Action at repository root.
- Standalone examples under `packages/validator/examples/`.
- Boundary audit and smoke-test scripts.
- Versioned conformance results and provenance hashes under `release/`.
- The public-corpus comparison report under `conformance-results/`.

## Repository Scope

Records itself is commercial closed-source software. This repository contains only the open-source validator packages extracted from Records.

This public repository must not contain the Records web application, Records API server, database schema, migrations, repositories, governance reports, customer integrations, environment files, or commercial deployment configuration.

`@records-fhir/bundled-profiles` is intentionally excluded from the default export until all bundled upstream FHIR and implementation-guide artifact licenses have been reviewed. Re-run the export with `--include-bundled-profiles` only after that review.

The validator packages are designed for standalone embedding. Host applications can provide optional profile, rule, persistence, and logging integrations through explicit package APIs.

## Practical Scope

Use this project when you need a TypeScript-native validator that runs in Node, CI, GitHub Actions, or product backends without starting the Java validator. It is strongest for FHIR JSON resource validation, StructureDefinition constraints, slicing, references, terminology checks, and structured issue metadata that downstream applications can store or display.

It is not a universal FHIR ecosystem implementation. XML and NDJSON input do not change the JSON parity headline. CDA, HL7 v2, CDS Hooks, SHC, DSIG, JSON5 harnesses, legacy STU3/DSTU versions, logical models, and site-level MII certification are outside the current headline support scope unless called out by a dedicated conformance lane.

## Runtime Profile & Reference Validators

`@records-fhir/validator` is a pure TypeScript / Node.js engine with no JVM setup. It is intended for CI pipelines, developer tooling, and Node.js backends that want fast, repeatable FHIR R4/R4B/R5/R6 feedback without embedding or provisioning a Java validator runtime.

Official reference validators — such as the upstream HL7 / HAPI `validator_cli.jar` or national reference validators — remain the reference oracle and arbiter. Use `@records-fhir/validator` alongside them rather than as a drop-in replacement. Specific national or implementation-guide scopes (such as German MII) are documented separately as scoped evidence lanes below rather than the primary positioning of this generic validator.

To keep runtime and memory comparisons verifiable on standard FHIR R4 resources (offline, `-tx n/a` / `local-only`), this repository ships a reproducible benchmark script and a weekly public GitHub Actions workflow (`.github/workflows/reference-benchmark.yml`):

```sh
npm run build
npm run benchmark:reference -- --hapi-jar /path/to/validator_cli.jar
```

Public workflow runs publish wall-clock timings, warm SDK throughput, and peak process RSS directly in the GitHub Actions job summary and JSON report artifact.

## FHIR Version Support

The package supports public FHIR versions `R4`, `R4B`, `R5`, and `R6`. R4B keeps the `hl7.fhir.r4b.core#4.3.0` package identity through `resolveFhirReleaseContext()`; validation and FHIRPath evaluation currently use the documented R4 maintenance adapter.

### Version and Terminology Architecture

- **Definitions & FHIR releases:** Snapshot-native validation per release family (`R4`, isolated `R4B` `4.3.0` scope, `R5`, and `R6` on the `r5` `fhirpath.js` fallback) backed by `WeakMap`-cached `CompiledProfilePlan` O(1) element/choice/slice lookup tables, without a `VersionConvertor` up-conversion into an internal R5 model and without legacy DSTU2/STU3 support. Evaluates `version-specific-use`, filters versioned core canonicals per release, recognizes `hl7.fhir.xver-extensions` URLs/modifier tables (without inner XVer payload synthesis yet), and resolves unversioned `url|version` canonicals via the 4-stage FHIR Camp 2025 pinning rules (`@records-fhir/validator/package-resolver`).
- **Terminology client & batching:** Uses native `fetch` with no cross-release `ValueSet`/`Parameters` conversion on the wire; configured servers declare `fhirVersions`, `preferredSystems`, and `snomedEditions` for release-aware routing and fallback, and servers are cached-probed via `GET /metadata` and `GET /metadata?mode=terminology` (`TerminologyCapabilities`) including `batch` interaction support. Strictly `coverage: 'complete'` local closed ValueSets use the two-phase pre-expanded fast-path by default, while concurrent uncached remote `$validate-code` calls to batch-capable servers automatically coalesce into FHIR `Bundle` (`type: "batch"`) `POST` requests with per-entry isolation and single-call fallback. Also supports `POST /ValueSet/$validate-code` with lifted `tx-resource` entries, safe R5→R4 inline metadata stripping, `valueSetVersion`/`systemVersion`/`defaultCodeSystemVersions`, edition-checked `Parameters` responses, and unverified preservation for unrouted SNOMED national extensions.
- **Host embedding hooks & instance-scoped DI:** Applications can pass instance-scoped `profileSource`, `customRulesSource`, `logger`, `terminologyHttpTransport`, `terminologyBrokerObserver`, and `terminologyProvider` directly on `new RecordsValidator({ ... })` for isolated concurrent instances, or configure module defaults via `configureTerminologyResolution({ provider })` and `@records-fhir/validator/host` (`setProfileSource()`, `withTerminologyApiHost()`, `withMarkdownValidationPolicy()`, `setTerminologyHttpTransport()`). See [Version and Terminology Architecture](./packages/validator/README.md#version-and-terminology-architecture) and [Embedder Boundaries](./packages/validator/README.md#embedder-boundaries).

## Validation Evidence

Historical evidence set: `validator-archived-evidence-2026-09-09`.

The public results and SHA-256 hashes are in [`release/validator-evidence.json`](./release/validator-evidence.json).
The exporting package versions are listed above. They are not the measured versions of these historical runs.

### Current candidate release acceptance

Candidate validator 0.16.5; validation-types 0.6.1.
Scoped R4 JSON acceptance was **530/530**. The raw criterion passed **527/530**, with 0 raw failures, 3 skips and 0 runtime errors. The 3 cases accepted by contract retain their Unknown verdicts.
MII clean precision: **441/441**, with **111 explicit exclusions**. This is clean-corpus precision, not reference parity or site certification.
Export verification authenticates the selected artifacts, unchanged validation/measurement inputs and retained input archives. Consumer guidance and evidence-verification tooling are compared separately; the original full inventory and measurement epoch remain unchanged. This does not verify a built runtime or installed profile packages, replay validation, or create a fresh measurement.
The mandatory release check recomputes the saved SDK outcomes and all separate reference contracts under an identical candidate content inventory. It retains the original measurement epoch and explicitly reports freshlyMeasured=false. Live R4 profile caches and imported terminology are not reloaded or claimed identical by the replay; Unknown membership remains unknown.
The Records source repository retains the full measurement inputs and replay receipts. This repository publishes the scoped results and SHA-256 digests.

### Public-server comparison

Measured 2026-09-30T11:26:58.922Z against HAPI 6.10.4; Records validator 0.8.0, validation-types 0.1.13.
Tested source revision: `2031e8ae3fd7aad4548c379398c7824482928bb4`; built runtime SHA-256: `9f795033ad596c1f4653aeaa9a8364c183615a12ff5a9f531b2b4ca63d8c1024`.
Current validator 0.8.0 compared with the SHA-verified HAPI 6.10.4 reference on the explicitly inventoried offline R4/R5 package stores. Public R4/R5 JSON resource validations with per-run profile modes and offline terminology. The base-mode run repeats resources also measured with declared profiles; counts are validation attempts, not unique resources. Unverifiable terminology boundaries are omitted before both verdict and error comparison; explicit semantic rule identities match findings one-to-one. Explanation/policy-adjusted agreement is not used as parity.

- All 24429 resource validation attempts across 60 comparison runs: 23906 matching error/no-error verdicts under the declared comparison rules; 16327 matching error comparisons under the declared comparison rules.
- base mode: 441 attempts in 1 runs; 438 matching error/no-error verdicts under the declared comparison rules; 328 matching error comparisons.
- declared mode: 23988 attempts in 59 runs; 23468 matching error/no-error verdicts under the declared comparison rules; 15999 matching error comparisons.
- Reference profiles incomplete: 2799; Records validation incomplete: 2322 (may overlap); resources without reference outcomes after execution failure: 0; Records runtime exceptions: 0.
- Comparable subset: 21566; matching verdicts: 21247; matching error comparisons: 15050.

These counts do not assert identical diagnostics, online terminology coverage, or 100% parity. Missing reference profiles remain visible in the full denominator.
Report, per-corpus input/package hashes and limitations: [`conformance-results/public-parity-2026-09-30.json`](./conformance-results/public-parity-2026-09-30.json).

HL7 JSON measurement: 2026-08-25T09:29:45.985Z; recorded Records application version: 0.10.1.

- Upstream manifest entries: 969; pre-filtered: 433; candidates: 536.
- Executed comparisons: 533; recorded passed: 533; failed: 0; errors: 0; runtime skipped: 3.
- Java baseline corpus commit: `8923095fc5e3750025f7dd71988c9e89083b1487`.
- Scope: FHIR JSON resource comparisons under the recorded report policy. XML, adjacent standards and pre-filtered fixtures are excluded.

The counts reproduce recorded statuses under that report’s comparison policy; they do not claim identical issue lists or a fresh measurement.

| Pre-filter reason recorded by the harness | Entries |
|---|---:|
| unsupported version (3.0) | 44 |
| XML resource (scored in the XML input lane) | 299 |
| disabled (use-test: false) | 17 |
| unsupported module (shc) | 11 |
| unsupported module (xver) | 13 |
| unsupported module (cda) | 4 |
| unsupported version (3.0.1) | 2 |
| unsupported version (1.4) | 1 |
| unsupported module (cdshooks) | 20 |
| unsupported module (json5) | 8 |
| unsupported module (v2) | 4 |
| logical model test | 1 |
| unsupported module (dsig) | 8 |
| no java baseline | 1 |

Runtime skip reasons: Configured terminology server lacks the SNOMED national edition required by the fixture: http://snomed.info/sct (3).

## MII 2026 Reference Scope

Measurement: 2026-07-23T10:42:01.818Z; profile scope: `mii-2026-reference`; terminology: `mii-local-blaze`.
231/231 measured resources passed, 0 failed, 0 execution errors, 22 skipped. MII package-example resources in the recorded profile/terminology scope; not site certification or full Must-Support readiness.

## FHIR Schema Dual-Path Scope

Measurement: 2026-07-23T10:56:55.070Z. 555 fixtures; 512 reference-covered.
418 clean, 71 matched, 11 graph-only, 0 Records-only, 0 divergent, 55 profile-missing, 0 execution errors.
Graph/current-engine comparison for selected structural/profile issue families; does not broaden the headline JSON lane.

### Provenance limits

Legacy reports do not record the npm validator/validation-types package versions or tested source revision; null means unknown and must not be filled from the exporting checkout.
The selection records the oracle and available provenance for each historical lane.


## 0.8.0 Publication Record — 6 October 2026

[Validator 0.8.0](https://www.npmjs.com/package/@records-fhir/validator/v/0.8.0) and [validation-types 0.1.13](https://www.npmjs.com/package/@records-fhir/validation-types/v/0.1.13) were published from monorepo source `25f74670af7bd54b82ce668094c4bb79ee1c76fa`. The [public release](https://github.com/medvertical/records-fhir-validator/releases/tag/validator-v0.8.0) and tags `validator-v0.8.0`, `v0.8.0`, and `v0` identify generated commit `2c6e342bd1828565b52c3c56833a4854f9edc2a7`.

The offline R4 lane records **387/390 raw passes** at the unchanged 0.7 threshold, with zero skips or runtime errors. **390/390 bounded acceptance** includes three independently checked contracts with three preserved Unknown boundaries. MII clean-corpus precision is **442/442 with 110 explicit exclusions**. The separate General R4 gate records **185/186**, with no exclusions and its original 99% threshold. These results do not establish universal HAPI/MII parity.

The separate live lane records **385 passes, 2 failures and 3 national SNOMED skips**, with zero runtime errors. Offline acceptance contracts are not applied to those live comparisons. Seven isolated publication quality gates passed with zero network attempts using authenticated finite original package stores and disabled downloads. Earlier reports that allowed home-directory FHIR cache fallback retain that limitation; finite stores do not prove a complete terminology dependency graph.

As of this date, the initial [public CI](https://github.com/medvertical/records-fhir-validator/actions/runs/37430716971) failed **13 of 6,737 tests** because four original FHIR Core definitions were missing from the test setup. The repaired cold export passes **6,737/6,737 tests in 632 files without skips**, typecheck, build, packaged-consumer smoke and the boundary audit. Its targeted development-lock refresh records zero npm audit vulnerabilities. This local pass is separate from public CI on the actual development commit. The CI badge tracks the development branch. Immutable release tags retain the original published snapshot.

## Examples

- [Standalone validation](./packages/validator/examples/standalone-validate.mjs)
- [Bulk folder validation](./packages/validator/examples/bulk-folder-validate.mjs)
- [GitHub workflow example](./packages/validator/examples/github-workflow.yml)

The package-level README contains the fuller API guide:
[`packages/validator/README.md`](./packages/validator/README.md).

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
npm run oss:audit-validator
npm run oss:smoke-validator
```

## Publishing Order

1. Publish `@records-fhir/validation-types`.
2. Publish `@records-fhir/validator`.
3. Publish `@records-fhir/bundled-profiles` only after third-party license review.

## License

Apache-2.0 for the validator packages unless a package-level notice states otherwise. Bundled third-party FHIR artifacts retain their upstream licenses and notices.


## Running the exported tests

Repository development uses Node.js 22.12 or later in the current Node 22 LTS line and `npm@11.19.0`. CI installs the same npm version before resolving the workspaces.

```bash
npm install --global npm@11.19.0
npm install
npm run build
npm test
```

These commands execute every portable package unit test against the workspace source.
Test startup authenticates the included partial CC0 FHIR R4 Core fixtures and copies them into a fresh repository-owned test store. Tests use this store through `FHIR_PACKAGE_CACHE_PATH`, independently of the developer's FHIR cache. [tests/fixtures/fhir-packages/manifest.json](./tests/fixtures/fhir-packages/manifest.json) records the original files, hashes and scope. The fixture store is finite and used only by tests. No fixture downloads occur.
The published SDK and CLI retain their declared Node.js 22.0 minimum.
The exact test scope is recorded in [tests/test-scope.json](./tests/test-scope.json).
The explicitly listed integration tests remain in the Records monorepo's profile-contract lane, with their original assertions and fixture identities. They use profile, terminology or corpus inputs held in that repository. Portable controls cover Quantity bindings, filesystem lookup, issue anchors and expression cache behavior.
