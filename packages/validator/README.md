# @records-fhir/validator

Pure TypeScript FHIR validation engine for R4, R4B, R5, and R6 resources.

The package validates FHIR resources against StructureDefinitions, FHIRPath constraints, terminology bindings, references, and optional custom rules without requiring a database or JVM. Records can wire database-backed profile and rule sources through dependency injection, while standalone consumers can run from local FHIR packages or optional bundled profiles.

This package is the open-source validator surface for `medvertical/records-fhir-validator`. The Records product itself is commercial closed source; it is not part of this package.

Use your own FHIR [terminology server](#terminology-servers) from the CLI,
GitHub Action, or Node.js SDK. The SDK also supports authentication and multiple servers.

Configure an ISO 4217 CodeSystem or a terminology server with currency coverage
to validate currency membership. The npm package ships no currency inventory.

[![npm](https://img.shields.io/npm/v/@records-fhir/validator)](https://www.npmjs.com/package/@records-fhir/validator)
[![npm downloads](https://img.shields.io/npm/dm/@records-fhir/validator)](https://www.npmjs.com/package/@records-fhir/validator)
[![FHIR](https://img.shields.io/badge/FHIR-R4%20%7C%20R4B%20%7C%20R5%20%7C%20R6-blue)](#fhir-version-routing-r4b)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)
[![DOI](https://img.shields.io/badge/DOI-10.5281%2Fzenodo.25748636-blue)](https://doi.org/10.5281/zenodo.25748636)

## Documentation & Online Surfaces

- **Validator overview & benchmarks:** [medvertical.com/validator](https://medvertical.com/validator)
- **Free online FHIR validator (browser UI, zero persistence):** [validator.records.medvertical.com](https://validator.records.medvertical.com)
- **Free stateless HTTP `$validate` API (synthetic payloads, zero persistence):** `POST https://validator.records.medvertical.com/api/public-validator/fhir/$validate?fhirVersion=R4` ([IG catalog](https://validator.records.medvertical.com/api/public-validator/catalog))
- **TypeScript guide & CLI:** [medvertical.com/developers/validator](https://medvertical.com/developers/validator) · [medvertical.com/developers/cli](https://medvertical.com/developers/cli)
- **Continuous FHIR validation & data quality platform:** [MedVertical Records](https://medvertical.com/records)

## Two-Minute Quickstart

Before installing, add this override to your application's root `package.json`:

```json
{
  "overrides": {
    "@lhncbc/ucum-lhc": {
      "csv-parse": "7.0.2"
    }
  }
}
```

This override selects a patched version of the CSV parser in UCUM. npm does not
inherit library overrides into consuming applications. See
[the dependency security notes](./SECURITY.md#transitive-csv-parser).
Existing consumer locks can also retain an affected transitive `js-yaml` version;
see [the lock-refresh guidance](./SECURITY.md#dependency-checks-for-080--6-october-2026) for the
upstream correction permitted by the existing dependency ranges.

Run the CLI directly with `npx` (no local package cache setup required):

```sh
# Validate a single JSON, XML, or NDJSON resource (example.org URLs allowed by default)
npx -p @records-fhir/validator records-fhir-validator ./patient.json

# Pin an Implementation Guide (auto-installs into ~/.fhir/packages when online; add --offline for air-gapped CI)
npx -p @records-fhir/validator records-fhir-validator ./patient.json --ig de.gematik.isik#5.1.3

# Validate against loose local StructureDefinition / ValueSet / CodeSystem / Questionnaire files or an offline TX Bundle
npx -p @records-fhir/validator records-fhir-validator ./patient.json --profile-file ./fsh-generated/resources --offline

# Apply the built-in MII KDS 2026 guidance preset
npx -p @records-fhir/validator records-fhir-validator ./patient.json --advisor @mii-kds

# Execute a gematik Referenzvalidator module directly from a local JAR alongside official tooling
npx -p @records-fhir/validator records-fhir-validator ./prescription.xml --pack ./referencevalidator-cli.jar#erp --offline

# Emit CI-native JUnit XML or SARIF 2.1.0 reports
npx -p @records-fhir/validator records-fhir-validator ./fixtures --format=junit --output reports/fhir-junit.xml
npx -p @records-fhir/validator records-fhir-validator ./fixtures --format=sarif --output results.sarif
```

`@records-fhir/validator` is designed as a fast JavaScript/TypeScript and CI/CD
feedback loop **alongside** official reference validators (such as the HL7 Java
Validator and the gematik Referenzvalidator); it does not replace official
certification tooling or act as an authoritative arbiter.

Or install locally in your project:

```sh
npm install @records-fhir/validator@0.17.1 @records-fhir/validation-types@0.6.2
npx --no-install records-fhir-validator ./fixtures --fail-on=warning
```

Embed the TypeScript API:

```ts
import { recordsValidator } from '@records-fhir/validator';

const issues = await recordsValidator.validateRequest({
  resource: { resourceType: 'Patient', id: 'example' },
  profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
  fhirVersion: 'R4',
});
```

Gate pull requests with the GitHub Action:

```yaml
- uses: medvertical/records-fhir-validator@v0.16.0
  with:
    validator-version: '0.16.0'
    paths: resources/**/*.json
    fhir-version: R4
    fail-on: error
```

## Repository Boundary

The source of truth is the Records monorepo under `packages/validator` and
`packages/validation-types`. Publication runs from a checked monorepo release
revision; [`medvertical/records-fhir-validator`](https://github.com/medvertical/records-fhir-validator)
is its generated public source mirror.

Included in the public boundary:

- Pure TypeScript validator runtime (`.`) and narrow public embedder SPI (`./host`).
- Validation orchestration and executors.
- StructureDefinition loading from filesystem/FHIR package sources.
- FHIRPath invariant execution.
- Terminology, reference, slicing, extension, metadata, and Bundle validators.
- OperationOutcome conversion helpers (`./conformance`).
- Static code-keyed `FixSuggestions` explanations and the simple dot-path `applyFixPatch` helper.
- Optional dependency injection hooks (`TerminologyProvider`, `ProfileSource`, `CustomRulesSource`, `EngineLogger`) for host applications.

Non-public / experimental subpaths (no semver stability guarantee for external consumers):

- `@records-fhir/validator/internal/platform` (`@internal` host integration bridge for the Records platform).
- `@records-fhir/validator/fhir-schema` (`@experimental` converter and validation-graph prototype).

Excluded from the public boundary:

- Records web application, Express API routes, controllers, and database persistence.
- Governance evidence reports, baselines/drift gates, team triage, and curated program presets (MII/EHDS).
- Profile-/slice-/FHIRPath-aware autofix generation, batch remediation work-orders, approval workflows, and before/after remediation evidence.
- Customer-specific integrations, authentication, and deployment configuration.

## Install

```sh
npm install @records-fhir/validator@0.16.0 @records-fhir/validation-types@0.6.0
```

For local profile validation, supply the exact FHIR Core and implementation-guide
packages required by your inputs. Optional bundled profiles retain their upstream
licenses and notices; `@records-fhir/bundled-profiles` is excluded from the default
public export until that license review is complete.

Installing the validator alone does not provide every profile or complete
terminology content. Package downloads are enabled by default; configure profile
sources and terminology independently when you require offline operation.

### Upgrading to 0.14.0

`@records-fhir/validator@0.14.0` pairs with `@records-fhir/validation-types@0.4.0` and requires **Node.js `>= 22.0.0`**:

- **Pure native `fetch` HTTP layer:** `axios` is no longer a runtime dependency.
- **Boundary sharpening:** `@records-fhir/validation-types@0.4.0` exports pure engine contracts (`EngineValidationSettings`, `createDefaultEngineValidationSettings`, `DEFAULT_ENGINE_VALIDATION_SETTINGS_R4`). Records-platform DTOs and curated program presets (such as `createMii2026ValidationSettings`) live outside the open-source package.
- **Host vs. internal subpaths:** public embedder hooks live on `@records-fhir/validator/host`; Records-platform internals moved to `@records-fhir/validator/internal/platform` (`@internal`).
- **Pre-`1.0` deprecations:** legacy internal validator classes exported on the root `.` entrypoint (`BestPracticeValidator`, `ExtensionValidator`, `SlicingValidator`, `ValueSetValidator`, `ConstraintValidator`, `SnapshotGenerator`) are marked `@deprecated` and scheduled for removal in `1.0.0`. Prefer `recordsValidator` or `getRecordsValidatorClass()`.
- **Source locations & CI output formats:** issues parsed from JSON, XML, and NDJSON carry exact 1-based `sourceLocation` (`line`, `column`, `endLine`, `endColumn`, `offset`), and the CLI adds `--format=sarif` (SARIF 2.1.0), `--format=operation-outcome`, `--lockfile`, `--advisor`, `--pack`, and `--stdin` / `-`.
- **Instance-scoped DI & performance:** `new RecordsValidator({ profileSource, customRulesSource, logger, terminologyHttpTransport, terminologyBrokerObserver })` isolates concurrent validator instances without mutating module globals, alongside `CompiledProfilePlan` O(1) snapshot indexing, `TwoPhaseTerminology` complete local ValueSet fast-path lookup, and automatic Remote-TX FHIR `batch` Bundle micro-batching.

### Upgrading from 0.9

Consumers that compose the exported runtime schemas need Zod 4. Consumers
that handle quality metric outcomes exhaustively need to handle
`observation`. Terminology checks can report incomplete evidence when a
binding or code system cannot be verified for the selected edition. Use the
issue completeness metadata when deciding whether a result is conclusive.

Use `parseFhirJson` for raw JSON input to retain the original decimal tokens
for FHIRPath validation. See the [0.10.1 changelog](./CHANGELOG.md#0101--2026-11-14)
for the release changes.

### Pinning

Three valid ways to pin the GitHub Action that wraps this validator,
depending on your trade-off between freshness and stability:

| Goal | Pin in `uses:` | Notes |
|---|---|---|
| Always-latest within current major | `medvertical/records-fhir-validator@v0` | Force-moved on every stable release; never advances onto a prerelease |
| Exact release (recommended for production CI) | `medvertical/records-fhir-validator@v0.16.0` | Immutable by release policy |
| Fixed Action source | `medvertical/records-fhir-validator@<commit-sha>` | Use the full commit SHA |

These references pin only the Action wrapper. It installs the npm validator
independently; without `validator-version` it selects `latest`, even when the
Action uses an exact tag or commit SHA. Pair a fixed Action ref with an exact
`validator-version` such as `'0.16.0'`, without `^` or `~`, as shown above.
Update both pins deliberately. Transitive npm dependencies, runner images,
FHIR packages and terminology sources require separate controls for reproducible
results.

The `validator-v<semver>` tag you may see on the public repo's release
page is the **npm tarball mirror** identifier — it titles the GitHub
release and lets you cross-reference a public-repo commit against an
npm tarball. It is not intended as a consumer pin; use `v<semver>` for
Action references.

For 0.8.0, the [public release](https://github.com/medvertical/records-fhir-validator/releases/tag/validator-v0.8.0)
and `validator-v0.8.0`, `v0.8.0`, and `v0` identify public commit
`2c6e342bd1828565b52c3c56833a4854f9edc2a7`. Both published npm packages
record monorepo source `25f74670af7bd54b82ce668094c4bb79ee1c76fa`.

## Examples

Three copy-pasteable starting points ship in
[`examples/`](./examples/README.md):

- `standalone-validate.mjs` — validate a single JSON file from a Node
  script.
- `bulk-folder-validate.mjs` — walk a folder, validate every `*.json`,
  exit non-zero on any error.
- `github-workflow.yml` — drop into `.github/workflows/` to gate PRs
  with the composite Action.

## Usage

### CLI

The npm package installs a small CLI for local checks and CI scripts:

```sh
records-fhir-validator <file-or-folder...> [options]
```

Common options:

| Option | Default | Purpose |
|---|---|---|
| `--profile-url <url>` | declared or FHIR-implied profiles, then the base profile | Override profile selection with one canonical profile for every resource. |
| `--profile-file <path>` | unset | Load loose JSON/XML `StructureDefinition`, `ValueSet`, `CodeSystem`, `Questionnaire`, or FHIR `Bundle` files (including offline terminology expansion bundles) from a file or folder. Repeatable. |
| `--tx-server <url>` | unset | Consult this FHIR terminology server when local evidence is insufficient. |
| `--tx-header <Name: Value>` | unset | Add a custom HTTP header for terminology server requests (repeatable; also honors `FHIR_TX_BEARER_TOKEN` env var without printing secrets). |
| `--package-cache <path>` | Default package sources | Use only this cache. Include FHIR core and the IG dependencies. |
| `--ig <id#version>` | unset | Pin an IG package version. Auto-installs missing packages and transitive dependencies when online; exits `2` with install guidance under `--offline`. Repeatable. |
| `--lockfile <file>` | unset | Load pinned IG package versions from a `.records-lock.json` file. |
| `--write-lockfile <file>` | unset | Resolve the full transitive `package.json` `dependencies` closure of pinned IGs (with SHA-256 manifest/tarball integrity digests, capped at `128` packages) and write a deterministic `.records-lock.json` compatible with `--lockfile`. |
| `--advisor <file\|@preset>` | unset | Apply advisor/guidance rules (`AdvisorRule`, HL7 `advisor.json`, Firely QC, gematik YAML/JSON, or built-in `@mii-kds`). |
| `--pack <file[#module]>` | unset | Apply a `CompiledValidationPack` (`.json`/`.zip`) or a gematik Referenzvalidator `.zip` / `referencevalidator-cli.jar#<module>` archive. |
| `--validation-date <date>` | unset | Simulate validation at `YYYY-MM-DD` for dated pack `dependencyLists`. |
| `--at-date <YYYY-MM-DD>` | unset | Route dated validation-pack cutover windows using an explicit business date (`resolveCutoverDependencyList`); surfaces `cutoverDate` in `--format=json`. |
| `--must-support` | off | Enable opt-in US Core `MustSupport` & USCDI choice-group readiness checks; appends additive `mustSupport` summary in `--format=json`. |
| `--must-support-severity <level>` | `info` | Severity override (`info`, `warning`, `error`) for MustSupport readiness findings (requires `--must-support`). |
| `--cross-resource` | off | Run cross-resource consistency checks across `Bundle` and `Parameters` entries (prescription/dispense order, PZN/ATC consistency, LOINC unit/method groups). |
| `--compare-baseline <file>` | unset | Compare current findings against a prior `--format=json` baseline file via `compareValidationRuns`, appending a deterministic `deltaReport` with `reportSha256`. |
| `--compare-ig <id#version>` | unset | Baseline IG package version for IG upgrade delta comparison (requires `--to-ig`); outputs a deterministic `ValidationDeltaReport` with `reportSha256`. |
| `--to-ig <id#version>` | unset | Candidate IG package version for IG upgrade delta comparison (requires `--compare-ig`). |
| `--include-fix-hints` | off | Enrich `--format=json` with deterministic and guided `remediationHints` (`generateRemediationHints`, zero clinical value fabrication). |
| `--actor <role\|canonical>` | unset | Opt-in FHIR Actor Obligation enforcement (`producer`, `consumer`, `all`, or an `ActorDefinition` canonical/short name) with transitive `inherit-obligations` support; adds `actorObligations` summary in `--format=json`. |
| `--actor-severity <level>` | `warning` | Severity override (`error`, `warning`, `info`) for actor obligation findings (requires `--actor`). |
| `--logical-model <spec>` | unset | Validate logical JSON or XML instances (including JSON without `resourceType`) against a `StructureDefinition` with `kind === 'logical'` loaded from a file path or canonical URL. |
| `--tx-log <file>` | unset | Write a deterministic JSON `TerminologyAuditLogSnapshot` (crumb-trail of local/cache/remote terminology lookups, sanitized of tokens/credentials) via symlink-safe atomic write. |
| `--include-tx-log` | off | Embed the deterministic `txLog` terminology audit log snapshot in `--format=json` output. |
| `--stdin` | off | Read a single FHIR JSON or XML resource from stdin (same as passing `-`). |
| `--offline` | off | Disable package downloads and remote terminology. |
| `--for-publication` | off | Enforce HL7 IG-Publisher publication checks such as rejecting `example.org` URLs (`structural-example-url`). |
| `--persist-terminology-index` | off | Opt in to writing a terminology index to an eligible package store. |
| `--workers <n>` | `1` | Number of worker threads for multi-file validation (`1`-`16`). |
| `--fhir-version R4\|R4B\|R5\|R6` | `R4` | Select the public FHIR version. |
| `--fail-on error\|warning\|none` | `error` | Control the process exit threshold. Note: offline unexpandable required bindings emit `warning` (`terminology-binding-unverified`), so use `--fail-on warning` or `--tx-server <url>` to fail CI on unverified bindings. |
| `--format text\|json\|sarif\|operation-outcome\|junit` | `text` | Print human-readable lines, structured JSON (including `validatorVersion` and `resolvedPackages` provenance on full JSON reports), SARIF 2.1.0, FHIR `OperationOutcome`, or CI-native JUnit XML. |
| `--output <file>` | stdout | Write validation output to a file. Parent directories are created. |
| `--summary-only` | off | Omit per-issue output and print only aggregate counts. |
| `--include <glob>` | `**/*.json`, `**/*.xml`, `**/*.ndjson` | Include matching FHIR input files when walking folders. Repeatable or comma-separated. |
| `--exclude <glob>` | none | Exclude matching FHIR input files when walking folders. Repeatable or comma-separated. |

> **CI note on `--fail-on` and offline terminology:** When a `ValueSet` uses an intensional filter (such as SNOMED CT `is-a`) or a whole-system include that cannot be expanded offline, the validator emits `terminology-binding-unverified` with `validationComplete: false` (`warning` for `required` bindings; `information` for `extensible`/`preferred`) instead of fabricating a false error. With the default `--fail-on error`, those `warning`s will **not** fail a CI build on their own — pass `--fail-on warning` to gate on unverified bindings offline, or configure `--tx-server <url>` so unexpandable checks delegate via `$validate-code` (local-first). Offline runs still reject deterministically with an `error` when `Coding.system` is not part of the `ValueSet`'s `compose`.

Example JSON, SARIF 2.1.0, JUnit XML, `OperationOutcome`, `--profile-file`, and stdin usage:

```sh
npx --no-install records-fhir-validator ./patient.json --format=json
npx --no-install records-fhir-validator ./fixtures --format=sarif --output results.sarif
npx --no-install records-fhir-validator ./fixtures --format=junit --output results-junit.xml
npx --no-install records-fhir-validator ./patient.json --format=operation-outcome
npx --no-install records-fhir-validator ./patient.json --profile-file ./my-profiles --offline
npx --no-install records-fhir-validator ./patient.json --advisor @mii-kds
npx --no-install records-fhir-validator ./prescription.xml --pack ./referencevalidator-cli.jar#erp --offline
cat ./patient.json | npx --no-install records-fhir-validator --stdin --format=json
npx --no-install records-fhir-validator ./fixtures --ig de.gematik.isik#5.1.3 --write-lockfile .records-lock.json
npx --no-install records-fhir-validator ./fixtures --lockfile .records-lock.json --offline --format=json --advisor ./advisor.json
npx --no-install records-fhir-validator ./patient.json --profile-file ./eu-profiles --actor producer --actor-severity error --format=json
npx --no-install records-fhir-validator ./hdr-instance.json --logical-model ./StructureDefinition-EHDSHospitalDischargeReport.json --offline
npx --no-install records-fhir-validator ./patient.json --tx-log ./tx-audit.json --include-tx-log --format=json
npx --no-install records-fhir-validator ./patient.json --profile-file ./us-core --must-support --must-support-severity warning --include-fix-hints --format=json
npx --no-install records-fhir-validator ./bundle.json --cross-resource --format=json
npx --no-install records-fhir-validator ./fixtures --pack ./erp-pack.json --at-date 2027-01-15 --format=json
npx --no-install records-fhir-validator ./fixtures --compare-baseline ./baseline.json --format=json
npx --no-install records-fhir-validator ./fixtures --compare-ig hl7.fhir.us.core#6.1.0 --to-ig hl7.fhir.us.core#7.0.0 --format=json
```

`@records-fhir/validator` also ships statutory DACH and US identifier/coding checks (German KVNR/LANR/ZANR/IKNR/BSNR/PZN/ICD-10-GM extensions, Austrian SVNR, Swiss AHV-13/GLN/ZSR, and US NPI/MBI/DEA/NDC), opt-in US Core MustSupport readiness, IG upgrade delta reports, dated cutover routing, cross-resource Bundle/Parameters consistency checks, and zero-fabrication remediation hints across both the CLI (`--include-fix-hints`) and `@records-fhir/mcp-server` (`remediationHints`). These checks provide a fast TypeScript/CI feedback loop **complementary to** official reference and testing tooling (such as the HL7 Java Validator, gematik Referenzvalidator, Inferno, and Matchbox); they are not ONC, CMS, or gematik certification tools and do not replace official reference validators.

Capturing `.records-lock.json` via `--write-lockfile <file>` pins the full resolved transitive IG dependency closure (`id`, `version`, `pin`, `dependencies`, and SHA-256 manifest/tarball digests) alongside `validatorVersion`. Every full `--format=json` CI report also emits top-level `validatorVersion` and `resolvedPackages` metadata (and additive `actorObligations` / `txLog` payloads when `--actor` / `--include-tx-log` are enabled) so IG, obligation, or terminology decisions can be audited deterministically alongside official reference validators (such as the HL7 Java Validator, gematik Referenzvalidator, or Matchbox).

In local 0.17.0 benchmarks on bundled + read-only `~/.fhir/packages` stores, persistent package-store indexing reduced `RecordsValidator` initialization + first `Patient` validation from `12,088.6 ms` to `924.0 ms` warm (`13.1x`) and `2,623.9 ms` cold (`4.6x`), while lossless conformance and slicing reuse reduced warm 100-entry IPS Document Bundle validation from `15,235 ms` local warm (`33,000 ms` prior baseline) to `2,764.1 ms` (`5.5x`–`11.9x`) with byte-identical issues. These measurements are local workload figures for fast CI/CD feedback loops complementary to official reference tooling, not certification claims.

Write a CI report while validating only selected files:

```sh
npx --no-install records-fhir-validator ./fixtures \
  --include 'fixtures/**/*.json' \
  --exclude 'fixtures/drafts/**' \
  --format=json \
  --summary-only \
  --output validation-report.json
```

To assess declared `compliesWithProfile` claims with a local package cache:

```sh
npx --no-install records-fhir-validator ./StructureDefinition-example.json \
  --format=json --offline --package-cache ./fhir-packages --ig 'example.ig#1.0.0'
```

Read `results[].profileCompliance` for each declared claim's canonical and
status (`pass`, `fail`, `unknown` or `unresolved`). A claim whose assessment
could not run has status `unknown`. Read paths and stable reason codes in the
matching issue's `details.reasons`. The CLI separates exit thresholds from
claim status, so a comparison harness using `--fail-on none` can test that
every input contains an assessed and passing claim.

```sh
jq -e '(.results | length > 0) and all(.results[];
  ((.profileCompliance // []) | length > 0) and
  all(.profileCompliance[]?; .status == "pass"))' records.json
```

The claim comparison can establish subset relationships from contained
ValueSets, definitions installed in the selected packages, and complete
expansions from an explicitly configured terminology server. A partial
expansion or an expansion for another edition leaves the comparison open.

Exit codes are stable for CI:

| Code | Meaning |
|---:|---|
| `0` | Validation completed and did not meet the `--fail-on` threshold. |
| `1` | Validation completed and met the `--fail-on` threshold. |
| `2` | Invalid CLI input, unreadable paths, no matched FHIR input files, or output write failure. |

### Terminology servers

Pass the server's FHIR base URL to the CLI (with optional `FHIR_TX_BEARER_TOKEN` or `--tx-header` for authenticated servers):

```sh
npx --no-install records-fhir-validator ./fixtures --tx-server https://terminology.example.org/fhir

# Authenticated terminology server (Bearer token via env var + tenant header)
FHIR_TX_BEARER_TOKEN="$TOKEN" npx --no-install records-fhir-validator ./fixtures \
  --tx-server https://terminology.example.org/fhir \
  --tx-header "X-Tenant-Id: my-tenant"
```

In GitHub Actions, add the URL to the validator step's existing inputs:

```yaml
with:
  tx-server: https://terminology.example.org/fhir
```

Both options use `local-first`. Pass an HTTP or HTTPS FHIR base URL. Header
and token values are never logged or echoed by the CLI; use the SDK for
OAuth2 client-credentials, mTLS, or multi-server routing.

Use `recordsValidator.configureTerminologyResolution()` to connect your own
FHIR terminology server before validating. Set `serverUrl` to the server's
FHIR base URL, including its FHIR version path when required — not a CodeSystem
canonical URL or an individual `$validate-code` endpoint.

```ts
import { recordsValidator } from '@records-fhir/validator';

await recordsValidator.configureTerminologyResolution({
  strategy: 'local-first',
  serverUrl: 'https://terminology.example.org/fhir', // Replace with your FHIR endpoint.
  reportUnverifiedBindings: true,
  strictUnverifiedRequiredBindings: true,
});

const issues = await recordsValidator.validateRequest({
  resource: {
    resourceType: 'Observation',
    status: 'final',
    code: { coding: [{ system: 'http://loinc.org', code: '718-7' }] },
  },
  fhirVersion: 'R4',
});
```

The endpoint must support the terminology operations and the CodeSystem/ValueSet
versions needed by your inputs. `$validate-code` and `$expand` delegation are
enabled by default. A configured URL alone does not establish complete
terminology coverage; unavailable or incomplete evidence remains unverified.
Profile/package loading is configured separately.

| Strategy | Behavior |
|---|---|
| `local-first` | Use local terminology evidence first, then consult the configured server when needed. |
| `server-first` | Prefer the configured server for terminology resolution, with local fallback. |
| `local-only` | Disable remote terminology calls; use only available local evidence. |

`local-only` does not disable profile/package downloads. For fully offline use,
also configure [local profile sources and download settings](#embedder-boundaries).

#### Authentication

Add `auth` alongside `serverUrl` for a protected endpoint. For example, read a
bearer token from your environment:

```ts
const token = process.env.TERMINOLOGY_TOKEN;
if (!token) throw new Error('Set TERMINOLOGY_TOKEN');

await recordsValidator.configureTerminologyResolution({
  strategy: 'local-first',
  serverUrl: 'https://terminology.example.org/fhir',
  auth: { type: 'bearer', token },
  reportUnverifiedBindings: true,
  strictUnverifiedRequiredBindings: true,
});
```

Authentication also supports `basic` (`username`, `password`), `oauth2`
(`clientId`, `clientSecret`, `tokenUrl`, optional `scope`) and `mtls`
(`clientCert`/`clientCertPath`, `clientKey`/`clientKeyPath`, optional
`caCert`/`caCertPath`). Omit `auth` for an anonymous endpoint.

#### Request settings and multiple servers

When passing an `EngineValidationSettings` object to `validateRequest()` or
`validateBatch()`, configure `settings.terminologyServers` and
`settings.terminologyResolution` there. Those settings replace the runtime's
terminology configuration for that validation; a preceding
`configureTerminologyResolution()` call does not override them.

```ts
import { recordsValidator } from '@records-fhir/validator';
import { createDefaultEngineValidationSettings } from '@records-fhir/validation-types';

const settings = createDefaultEngineValidationSettings('R4');
settings.terminologyServers = [{
  id: 'my-terminology',
  name: 'My terminology server',
  url: 'https://terminology.example.org/fhir',
  enabled: true,
  fhirVersions: ['R4'],
  status: 'unknown',
  failureCount: 0,
  lastFailureTime: null,
  circuitOpen: false,
  responseTimeAvg: 0,
}];
settings.terminologyResolution = {
  ...settings.terminologyResolution,
  strategy: 'local-first',
  reportUnverifiedBindings: true,
  strictUnverifiedRequiredBindings: true,
};

const issues = await recordsValidator.validateRequest({
  resource: { resourceType: 'Patient', id: 'example', gender: 'female' },
  fhirVersion: 'R4',
  settings,
});
```

This replaces the preset's server list with your own. Add further entries for
multiple endpoints; each entry takes its credentials in `authConfig`.
`preferredSystems` routes matching CodeSystem URIs, such as `http://loinc.org`,
to a suitable server before a general fallback. `fhirVersions`, `enabled` and
`circuitOpen` constrain selection. Declare supported SNOMED editions through
`snomedEditions` when routing edition-specific requests.

For low-level configuration, `configureTerminologyResolution()` also accepts
a `servers` list with `id`, `url`, `enabled`, `fhirVersions` and the same optional
routing/authentication fields. Without that list, `serverUrl` and `auth` apply
to all remote terminology lookups. The singleton configuration is shared;
configure it during startup, or use separate validator instances for independent
configurations.

#### Explicit terminology default editions

An integration that establishes an edition may set `defaultCodeSystemVersions` in `TerminologyResolutionConfig`, or `settings.terminologyResolution.defaultCodeSystemVersions` in a validation request. Map an exact CodeSystem URI to its own business version. For example, the SNOMED key `http://snomed.info/sct` can select `http://snomed.info/sct/900000000000207008/version/20250201`.

The setting is optional and captured within the runtime scope. Explicit Coding and ValueSet compose versions retain precedence for their operations. Reconfiguration without the map clears previous defaults. Inputs are unchanged, and matching terminology evidence remains required. A verified whole named inventory can establish absence of a named identifier in its own edition; it does not establish ECL, postcoordination or expansion. The current versionless subsumption transport remains unknown for a system with a default edition. Result cache hashes include this setting.

### XML and NDJSON input adapters

The same bounded adapters are available to embedders:

```ts
import { parseFhirNdjson, parseFhirXml } from '@records-fhir/validator';

const xml = parseFhirXml(xmlSource, {
  maxBytes: 20 * 1024 * 1024,
  maxDepth: 200,
  maxNodes: 1_000_000,
});
const ndjson = parseFhirNdjson(ndjsonSource, {
  maxBytes: 20 * 1024 * 1024,
  maxLineBytes: 2 * 1024 * 1024,
  maxRecords: 100_000,
});
```

Both return normalized `resources` and a `sourceMap`. XML accepts only the
FHIR/XHTML namespaces and rejects DTD/entity declarations; NDJSON requires one
FHIR resource object per non-empty line.

```json
{
  "summary": { "files": 1, "errors": 0, "warnings": 1, "issues": 1 },
  "results": [
    {
      "file": "/workspace/patient.json",
      "resourceType": "Patient",
      "profileUrl": "http://hl7.org/fhir/StructureDefinition/Patient",
      "issues": [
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
      ]
    }
  ],
  "validatorVersion": "0.17.1",
  "resolvedPackages": []
}
```

## Runtime Profile & Reference Validators

`@records-fhir/validator` runs in pure TypeScript / Node.js without a JVM runtime, making it suitable for CI pipelines, developer tooling, and Node.js services that need lightweight FHIR R4/R4B/R5/R6 validation.

Official reference validators (such as the upstream HL7 / HAPI `validator_cli.jar` or national reference validators) remain the reference oracle and arbiter; `@records-fhir/validator` runs alongside them rather than replacing them. Domain- or country-specific profile scopes (such as German MII) are tracked as separate conformance lanes rather than the core positioning of the generic validator.

The public repository (`medvertical/records-fhir-validator`) includes a reproducible generic FHIR R4 runtime benchmark against the SHA-256-pinned HL7 `validator_cli.jar` (`.github/workflows/reference-benchmark.yml` and `npm run benchmark:reference`), reporting wall-clock runtime, warm SDK latency, and peak RSS under offline terminology (`-tx n/a` / `local-only`).

## Local Quality Guarantees

Every release is backed by local checks that do not require GitHub Actions:

```sh
npm run quality:validator-perf-baseline
npx vitest run packages/validator/src/core/__tests__/golden-quality-corpus.test.ts
npm run architecture:validator-mirror
npm run oss:smoke-validator
```

What these checks cover:

- CLI behavior: help text, report writing, summary-only mode, include/exclude
  filters, output errors, and stable exit code `2` for usage/input failures.
- Golden defect anchors: representative R4 fixtures are matched by severity,
  issue-code family, path pattern, and stable issue fingerprints rather than
  brittle message text.
- Local performance baseline: 25 generated R4 fixtures, local-only terminology,
  no HTTP terminology calls, separated cold-start/warmup/measured windows,
  peak RSS tracking, and budget checks for mean/p95/worst timings.
- Public package boundary: mirror imports and packed npm-package smoke tests.

### Known Limits

- The CLI accepts JSON, FHIR XML, and one-resource-per-line NDJSON. XML and
  NDJSON use bounded input adapters, but their Java-baseline parity metrics are
  reported separately from the headline JSON-resource score. Turtle, CDA,
  HL7 v2, FML, CDS Hooks, SHC, and DSIG still need dedicated loaders or
  validators.
- Local-only terminology avoids network calls. It can verify bundled/local
  expansions, but server-only terminology semantics require explicit terminology
  server configuration through the CLI, Action, or SDK.
- Golden corpus assertions are contract anchors, not exact OperationOutcome
  snapshots. This is intentional: message wording can improve without breaking
  the defect-detection guarantee.

### Quick start (singleton)

For most use cases, use the lazy singleton — no class instantiation,
profile source pre-wired to the package's defaults:

```ts
import {
  recordsValidator,
  setProfileSource,
  createFilesystemProfileSource,
} from '@records-fhir/validator';

// Optional: point at a local FHIR package directory.
// Skip this if `~/.fhir/packages` is populated or you installed
// `@records-fhir/bundled-profiles`.
setProfileSource(createFilesystemProfileSource({
  packageDirs: ['./fhir-packages'],
}));

const issues = await recordsValidator.validateRequest({
  resource: {
    resourceType: 'Patient',
    id: 'example',
    name: [{ family: 'Doe' }],
  },
  profileUrl: 'http://hl7.org/fhir/StructureDefinition/Patient',
  fhirVersion: 'R4', // 'R4' | 'R4B' | 'R5' | 'R6'
});
```

For ordered batch output, use `validateAll`. It preserves input order and wraps
each resource with `isValid`, `index`, `resourceType`, `id`, and `issues` while
using the optimized batch path when all inputs share profile/settings:

```ts
const results = await recordsValidator.validateAll([
  { resource: { resourceType: 'Patient', id: 'p1' } },
  {
    resource: { resourceType: 'Observation', id: 'o1', status: 'final' },
    profileUrl: 'http://hl7.org/fhir/StructureDefinition/Observation',
  },
], {
  fhirVersion: 'R4',
  maxConcurrency: 8,
  continueOnError: true,
});
```

### FHIR-implied Observation profiles

When an Observation has no explicit profile argument or `meta.profile`, the
validator recognizes the core vital-sign profiles implied by their defining
LOINC or SNOMED CT codes. This matches the reference validator behavior for
respiratory rate, heart rate, oxygen saturation, body temperature, height,
head circumference, weight, BMI, blood pressure, and vital-sign panels.

Use the same deterministic policy in host code through the public helper:

```ts
import { inferCodeBasedProfiles } from '@records-fhir/validator';

const profiles = inferCodeBasedProfiles({
  resourceType: 'Observation',
  code: {
    coding: [{ system: 'http://loinc.org', code: '85354-9' }],
  },
});
// → ['http://hl7.org/fhir/StructureDefinition/bp']
```

Contained resources are validated recursively through the same structural,
profile, terminology, reference, and custom-rule aspects. Their findings are
reported on parent-relative paths such as
`Observation.contained[0].name[0].family`.

### Class form (full control & instance-scoped DI)

Each `RecordsValidator` instance can supply its own `profileSource`, `customRulesSource`, `logger`, `terminologyHttpTransport`, and `terminologyBrokerObserver` without mutating module globals, so multiple instances run concurrently in one Node.js process with zero state bleed:

```ts
import { getRecordsValidatorClass, createFilesystemProfileSource } from '@records-fhir/validator';

const RecordsValidator = await getRecordsValidatorClass();
const validator = new RecordsValidator({
  enableCaching: true,
  strictMode: false,
  profileSource: createFilesystemProfileSource({ packageDirs: ['./fhir-packages'] }),
  logger: myLogger,
});

const issues = await validator.validate({ resourceType: 'Patient' });
```

### Pinned IG packages (e.g. MII KDS 2026)

Pin exact IG package versions through `createDefaultEngineValidationSettings('R4')` (or via a `.records-lock.json` file with `--lockfile`). Place the required IGs, core FHIR package, and declared dependencies in a local package cache using the `<package-id>#<version>/package/` layout, and supply a terminology source when validation needs evidence beyond the installed resources:

```js
import { readFile } from 'node:fs/promises';
import {
  getRecordsValidatorClass,
  createFilesystemProfileSource,
  parseFhirJson,
} from '@records-fhir/validator';
import { createDefaultEngineValidationSettings } from '@records-fhir/validation-types';

const packageCachePath = new URL('./fhir-package-cache/', import.meta.url).pathname;
const settings = createDefaultEngineValidationSettings('R4', {
  packageDownload: { autoDownload: false },
});
const RecordsValidator = await getRecordsValidatorClass();
const validator = new RecordsValidator({
  packageCachePath,
  bundledProfilesPath: packageCachePath,
  autoDownload: false,
  profileSource: createFilesystemProfileSource({
    packageDirs: [packageCachePath],
    packageVersionPins: {
      'de.medizininformatikinitiative.kerndatensatz.person': '2026.0.0',
    },
  }),
});
const { resources } = parseFhirJson(await readFile('./patient.json', 'utf8'));
console.log(await validator.validateBatch(resources, { fhirVersion: 'R4', settings }));
```

The SDK uses the resource's declared profile. Curated program presets (MII/EHDS), Records workspace activation, and DQA programs are managed in the Records application.

### FHIR version routing (R4B)

`PublicFhirVersion` accepts `'R4' | 'R4B' | 'R5' | 'R6'`. R4B retains
the explicit `hl7.fhir.r4b.core#4.3.0` package identity while validation and
FHIRPath evaluation currently use the R4 maintenance adapter. Use
`resolveFhirReleaseContext` when package provenance matters and
`toInternalFhirVersion` only when an engine literal is required:

```ts
import {
  resolveFhirReleaseContext,
  toInternalFhirVersion,
  type PublicFhirVersion,
} from '@records-fhir/validator';

const v: PublicFhirVersion = 'R4B';
resolveFhirReleaseContext(v);
// → { publicVersion: 'R4B', engineVersion: 'R4',
//     corePackage: 'hl7.fhir.r4b.core#4.3.0',
//     fhirPathModel: 'r4', compatibilityMode: 'r4b-maintenance-adapter' }
toInternalFhirVersion(v); // → 'R4'
```

### Stable issue fingerprints

Use `issueFingerprint` when storing regression snapshots or grouping validation
findings across releases. It is stable across wording, `details`, timestamps,
and generated issue IDs; it changes when the issue identity changes
(`severity`, `code`, `path`, `resourceType`, `profile`, or `ruleId`).

```ts
import { issueFingerprint } from '@records-fhir/validator';

const fingerprint = issueFingerprint(issues[0]);
```

### Apply a fix-suggestion patch

The catalog ships ~290 structured patches; `applyFixPatch` is the
executor:

```ts
import { applyFixPatch, getFixSuggestion } from '@records-fhir/validator';

const suggestion = getFixSuggestion('terminology-binding-required');
const result = applyFixPatch(
  { resourceType: 'Patient', id: 'p1' },
  { action: 'add', path: 'Patient.gender', value: 'other' },
);
// result.applied → true
// result.resource → { resourceType: 'Patient', id: 'p1', gender: 'other' }
```

### Custom Rules with the FHIRPath sandbox

User-defined Custom Rules go through a static safety pre-flight
before fhirpath.js evaluates them. Pathological expressions
(unbounded `repeat()`, deep `where()` nesting, megabyte regexes) are
rejected with a clear reason; legitimate FHIR core constraints sit
well under the limits.

```ts
import { checkFhirpathSandbox } from '@records-fhir/validator';

checkFhirpathSandbox('Patient.name.exists()');
// → { ok: true, metrics: { expressionLength: 21, functionCallCount: 1, nestingDepth: 1 } }

checkFhirpathSandbox('a'.repeat(5000));
// → { ok: false, reason: 'Expression length 5000 exceeds limit 4096', metrics: { ... } }
```

The same API is available through the explicit
`@records-fhir/validator/validators/fhirpath-sandbox` subpath for consumers
that prefer capability-specific imports.

### Routing engine logs

By default the engine logs to `console.{debug,info,warn,error}`. Wire
in your own logger (Winston, pino, …) via `setEngineLogger`:

```ts
import { setEngineLogger } from '@records-fhir/validator';

setEngineLogger({
  debug: () => {},                       // silence debug
  info:  (msg, meta) => myLogger.info(msg, meta),
  warn:  (msg, meta) => myLogger.warn(msg, meta),
  error: (msg, meta) => myLogger.error(msg, meta),
});
```

## Public Imports

Most consumers should import from the package root:

```ts
import { recordsValidator, getRecordsValidatorClass, parseFhirJson } from '@records-fhir/validator';
```

> Legacy internal validator classes exported on `.` (`BestPracticeValidator`, `ExtensionValidator`, `SlicingValidator`, `ValueSetValidator`, `ConstraintValidator`, `SnapshotGenerator`) are `@deprecated` in `0.14.0` and scheduled for removal in `1.0.0`.

Host applications embedding the validator with custom profile stores, in-process terminology adapters, or custom HTTP transports should import from the host subpath:

```ts
import {
  setProfileSource,
  withTerminologyApiHost,
  withMarkdownValidationPolicy,
  setTerminologyHttpTransport,
  type ProfileSource,
  type TerminologyApiHost,
  type TerminologyProvider,
} from '@records-fhir/validator/host';
```

Deterministic canonical and package version resolution helpers are exported on the package-resolver subpath:

```ts
import { pinCanonicals, treeShake, generateLockFile } from '@records-fhir/validator/package-resolver';
```

Repository quality and conformance tooling can use the explicit conformance subpath:

```ts
import { toOperationOutcome } from '@records-fhir/validator/conformance';
```

FHIRPath sandbox consumers can use the explicit stable subpath:

```ts
import { checkFhirpathSandbox } from '@records-fhir/validator/validators/fhirpath-sandbox';
```

Deep imports that are not listed in `exports` are internal and can change without notice.

## Version and Terminology Architecture

### Definition and FHIR release model (`R4` | `R4B` | `R5` | `R6`)

Unlike the HL7 Java reference validator (`org.hl7.fhir.validation`), `@records-fhir/validator` does **not** up-convert conformance definitions through a `VersionConvertor` layer into a single internal R5 meta-model, and it does not support legacy DSTU2/STU3 (`1.0`/`1.4`/`3.0`) releases. Instead, it validates directly against JSON `StructureDefinition` snapshots per release family:

- **R4 (`4.0.1`)** — native `hl7.fhir.r4.core#4.0.1` definitions and `fhirpath/fhir-context/r4` model.
- **R4B (`4.3.0`)** — isolated `hl7.fhir.r4b.core#4.3.0` package and profile-cache scope (`resolveFhirReleaseContext('R4B')`), routed through the `r4b-maintenance-adapter` (`r4` FHIRPath model).
- **R5 (`5.0.0`)** — native `hl7.fhir.r5.core#5.0.0` definitions and `fhirpath/fhir-context/r5` model.
- **R6 (`6.0.0-ballot4`)** — native `hl7.fhir.r6.core#6.0.0-ballot4` definitions, falling back to the `r5` `fhirpath.js` model context until upstream `fhirpath.js` ships an `r6` model.

Cross-version and business-version mechanics in definitions:

- **Release-scoped core canonicals:** versioned core URLs (`http://hl7.org/fhir/4.0/StructureDefinition/...` vs `/5.0/...`) are normalized and filtered to the active release family so cross-release extension definitions do not leak across passes.
- **`version-specific-use` extension:** `startFhirVersion` and `endFhirVersion` ranges on `ElementDefinition.type._targetProfile` and `SearchParameter._base` are evaluated at `major.minor` granularity (`4.0`, `4.3`, `5.0`, `6.0`).
- **Cross-version (XVer) extensions:** URLs matching `http://hl7.org/fhir/<release>/StructureDefinition/extension-<Type>.<path>` and modifier-path tables from `hl7.fhir.xver-extensions#0.1.0` are recognized; full inner cross-version element synthesis/conversion for XVer extension payloads is not implemented yet.
- **Canonical business versions (`url|version`):** unversioned canonical references resolve deterministically using the 4-stage candidate ranking finalized at FHIR Camp 2025 (`active` status → `hl7.terminology` → `hl7.fhir.*.core` → highest semver/date/integer/alpha version), with explicit `pin`, `replace`, and `skip` overrides (`@records-fhir/validator/package-resolver`) plus R5/R6 partial canonical version matching (`|1.0` → `1.0.x`).

### Terminology client protocol and edition handling

- **Release routing and cross-release protection:** entries in `settings.terminologyServers` declare supported `fhirVersions`, `preferredSystems`, and `snomedEditions`, and the router selects an eligible server for the active release, falling back across configured servers when one reports `value-set-not-found`. When a server omits explicit `fhirVersions` or `snomedEditions` (for example via `--tx-server`), the client probes `GET /metadata` and `GET /metadata?mode=terminology` once per server scope (cached) to discover its FHIR release and SNOMED editions. When an `R5`/`R6` validation sends an inline `ValueSet` to an `R4` server, harmless R5 metadata (`versionAlgorithm[x]`, `copyrightLabel`, `approvalDate`, `lastReviewDate`) is stripped on a copy before `POST`, while R5-only `compose` constructs (`compose.property`, `child-of`/`descendent-leaf` filters) return `outcome: 'unverified'` (`reason: 'release-incompatible-valueset'`) deterministically.
- **Wire operations & FHIR `batch` micro-batching:** uses `GET /ValueSet/$validate-code` (`url`, `valueSetVersion`, `system`, `systemVersion`, `inferSystem`), falling back to `POST /ValueSet/$validate-code` with `Parameters` (`valueSet` plus contained `ValueSet` definitions lifted into `tx-resource` parameters) when the server does not know the canonical URL, alongside `GET /CodeSystem/$validate-code` and `GET /ValueSet/$expand`. When `/metadata` advertises `batch` interaction support (auto-probed once per server scope on the default HTTP transport), concurrent uncached `$validate-code` requests to the same server/scope are automatically coalesced into a single FHIR `Bundle` (`type: "batch"`) `POST` with per-entry isolation and transparent single-call fallback if batching fails.
- **Two-phase local ValueSet fast-path & `CompiledProfilePlan`:** strictly `coverage: 'complete'` local closed ValueSets use pre-expanded O(1) lookup by default (never substituting `partial`/`unknown` expansions or bypassing display/version/inactive checks), and `StructureDefinition` snapshots are compiled once into `WeakMap`-cached `CompiledProfilePlan` lookup tables for O(1) element, choice `[x]`, and slice access.
- **CodeSystem and ValueSet versions:** splits `url|version` into `valueSetVersion` / `systemVersion` (or `version`), ranks unversioned multi-year package editions by `resourceVersion` and `content: 'complete'` (selecting the newest complete edition), honors request-scoped `defaultCodeSystemVersions` for edition pinning, validates `Coding.version` against `ValueSet.compose.include[].version` (including versionless-include active-version warnings on local/core systems), verifies that any `version` returned in `Parameters` matches the requested CodeSystem version (treating version mismatches as unverified/failure rather than valid), inspects `http://hl7.org/fhir/tools/CodeSystem/tx-issue-type` (preserving `information` display advisories instead of promoting them to errors), and keeps unrouted SNOMED national extensions `unverified` rather than false-invalid.

## Standalone vs. Records Integration

Standalone use does not require a database, Records API server, or Java. Host
applications can provide optional integration hooks for profile resolution,
terminology execution, custom business rules, and logging.

Records uses the same validator as its default engine, but the Records
application code is not required to embed this package.

## Embedder Boundaries

The package does not import Records server modules, database code, Express handlers, or application settings. Embedders can pass instance-scoped DI options directly on `new RecordsValidator({ profileSource, customRulesSource, logger, terminologyHttpTransport, terminologyBrokerObserver, terminologyProvider })` for concurrent multi-instance isolation, or configure module-level defaults via `@records-fhir/validator/host`:

- `setProfileSource()` for database-backed, package-scoped, or in-memory profile and canonical resource resolution (`ProfileSource`).
- `configureTerminologyResolution({ provider })` or `new RecordsValidator({ terminologyProvider })` (with `TerminologyProvider` exported from `@records-fhir/validator` and `@records-fhir/validator/host`) to plug in an in-process terminology engine using named request objects (`validateCode`, `validateCodeInCodeSystem`, `expandValueSet`, `subsumes`) without HTTP transport; instance-configured providers are preserved across `applySettings()`.
- `withTerminologyApiHost()` for low-level routing of `TerminologyApiHost` calls across worker/AsyncLocalStorage boundaries.
- `withMarkdownValidationPolicy({ allowHtml })` to scope strict HTML-in-markdown enforcement (`FHIR-38714`) across async validation calls.
- `setTerminologyHttpTransport()` to intercept or replace the underlying HTTP `get`/`post` transport used by `TerminologyApiClient`.
- `setCustomRulesSource()` for user-defined business rules.
- `setEngineLogger()` for host logging.

```ts
import { recordsValidator, type TerminologyProvider } from '@records-fhir/validator';

const provider: TerminologyProvider = {
  async validateCode({ code, system, valueSetUrl }) {
    const ok = await myTerminologyEngine.checkMembership(code, system, valueSetUrl);
    return { accepted: ok, outcome: ok ? 'valid' : 'invalid' };
  },
  async validateCodeInCodeSystem({ code, system, display }) {
    return myTerminologyEngine.checkCodeSystem(code, system, display);
  },
  async expandValueSet({ valueSetUrl }) {
    return myTerminologyEngine.expand(valueSetUrl);
  },
  async subsumes({ system, codeA, codeB }) {
    return myTerminologyEngine.subsumes(system, codeA, codeB);
  },
};

await recordsValidator.configureTerminologyResolution({
  strategy: 'local-first',
  provider,
});
```

```ts
import { recordsValidator } from '@records-fhir/validator';
import {
  setProfileSource,
  withTerminologyApiHost,
  type TerminologyApiHost,
} from '@records-fhir/validator/host';

setProfileSource({
  async findByUrl(url, fhirVersion) {
    return myDefinitionStore.getStructureDefinition(url, fhirVersion) ?? null;
  },
});

const txHost: TerminologyApiHost = {
  execute(request) {
    // Delegate $validate-code / $expand / $subsumes to your own JS terminology client or engine
    return myTerminologyAdapter.dispatch(request);
  },
};

const issues = await withTerminologyApiHost(txHost, () =>
  recordsValidator.validateRequest({
    resource: { resourceType: 'Patient', id: 'example', gender: 'female' },
    fhirVersion: 'R4',
  }),
);
```

Without host integrations, the validator runs standalone with its default profile
source and no-op custom-rule hooks. Standalone use does not imply offline use:
`autoDownload` is enabled by default. For controlled offline validation, provide
exact local package directories and version pins through
`createFilesystemProfileSource({ packageDirs, packageVersionPins })`, configure
`packageCachePath` and `bundledProfilesPath`, and disable downloads in both the
validator configuration and request `settings.packageDownload.autoDownload`.
Configure terminology package directories and local-only terminology separately;
missing or incomplete content must remain unverifiable rather than count as a
complete terminology check.

## Practical Scope

Use this package when you need a TypeScript-native validator that runs in Node,
CI, GitHub Actions, or product backends without starting the Java validator.
It is strongest for FHIR JSON resource validation, StructureDefinition
constraints, slicing, references, terminology checks, and structured issue
metadata that downstream applications can store or display.

The package is not a claim of universal FHIR ecosystem coverage. The XML and
NDJSON adapters do not change the JSON parity headline. CDA, HL7 v2, CDS Hooks,
SHC, DSIG, JSON5, matchetype, FML (`.fml`), and NDJSON (`.ndjson`) harnesses,
legacy STU3/DSTU versions, logical models, and site-level MII certification
remain outside the current headline support scope unless called out by a
dedicated conformance lane.

## Published 0.8.0 release — 6 October 2026

[`@records-fhir/validator@0.8.0`](https://www.npmjs.com/package/@records-fhir/validator/v/0.8.0) and [`@records-fhir/validation-types@0.1.13`](https://www.npmjs.com/package/@records-fhir/validation-types/v/0.1.13) are published. The [public source release](https://github.com/medvertical/records-fhir-validator/releases/tag/validator-v0.8.0) preserves the immutable npm source revision listed above.

The [0.8.0 release contract](https://github.com/medvertical/records-fhir-validator/blob/validator-v0.8.0/conformance-results/validator-current-release.json) binds package versions, built runtime, maintained measurement tools, dependency manifests and original corpora to SHA-256-pinned evidence. Replay preserves its measurement epoch; it is not a fresh validator measurement.

| Measured lane | Result | Qualification |
|---|---|---|
| Offline R4 raw comparison | **387/390** | Unchanged 0.7 threshold; zero skips or runtime errors. |
| Offline R4 bounded acceptance | **390/390** | Three independently checked contracts, with three Unknown boundaries preserved. |
| MII clean-corpus precision | **442/442** | **110 explicit exclusions**; scoped precision, not complete terminology validation or site certification. |
| General R4 quality gate | **185/186** | No exclusions; original 99% threshold. |
| Separate live comparison | **385 passes / 2 failures / 3 skips** | Zero runtime errors; skips require unavailable national SNOMED editions. Offline contracts are not applied to live rows. |

The MII measurement corrects eleven ICU profile claims and one duplicated Laboratory business version to their own definitions; all other fixture fields remain unchanged.

The three offline contracts qualify unknown ASK/PZN membership, the declared Java message cap and an independently proved local ValueSet conflict; independent clinical errors remain errors. The raw R4 regression gate remains red. The MII Laboratory example retains an incomplete terminology check. These results do not establish diagnostic identity or universal HAPI/MII parity.

The successful [publication run](https://github.com/medvertical/records/actions/runs/37428589959) passed type checks, packaged-consumer checks and seven isolated quality gates with zero network attempts. It used authenticated finite original package stores with downloads disabled. Historical measurements that allowed a home-directory FHIR cache fallback do not acquire that isolation proof retroactively; these stores also do not establish a complete terminology dependency graph.

As of 6 October 2026, the initial [public CI](https://github.com/medvertical/records-fhir-validator/actions/runs/37430716971) failed **13 of 6,737 tests** because four original Core definitions were absent from its test setup. The repaired cold export passes **6,737/6,737 tests in 632 files without skips**, typecheck, build, packaged-consumer smoke and the boundary audit. The targeted development-lock refresh records zero npm audit vulnerabilities. This local pass is separate from public CI on the actual development commit; consult the [public CI workflow](https://github.com/medvertical/records-fhir-validator/actions/workflows/ci.yml) for its current status. The root README’s CI badge tracks the development branch, while immutable release tags retain their published snapshot.

## Historical Conformance Evidence

The following subsections retain historical measurements and planning snapshots.
Their headline figures and contexts differ; they do not certify the currently
exported package. The public repository README and
`release/validator-evidence.json` identify the explicitly selected reports,
measurement dates, scope and provenance limits. A matching package version alone
does not establish a matching source or runtime.

An earlier HL7 `FHIR/fhir-test-cases` headline reported 100.0% of executable
comparison tests passing. Its report was generated on 2026-07-23 from pinned
upstream commit `8923095fc5e3750025f7dd71988c9e89083b1487`. The local artifact
used for this update was
`conformance-results/report-2026-07-23.json`.

The upstream manifest contains more than 900 entries. Records does not claim
that all manifest entries were executable in that archived TypeScript validator
mode. The earlier reported 100.0% referred to the JSON resource validation subset
that could be compared against the Java validator's expected `OperationOutcome` in
that archived lane. Its detailed table below records 531 raw passes and two
failures; the earlier 100.0% headline is not a current release claim.

| Stage | Count | Meaning |
|---|---:|---|
| Upstream manifest entries | 969 | All entries in `FHIR/fhir-test-cases/validator/manifest.json` at commit `8923095`. |
| Pre-filtered out | 433 | Outside this lane before execution, including one entry where the upstream manifest does not declare a `java` baseline. |
| Candidate comparison set | 536 | R4/R5/R6 or unversioned JSON-oriented entries where the upstream manifest declares a `java` baseline. |
| Runtime skipped | 3 | Fixtures requiring a SNOMED national edition the public terminology server does not carry. |
| Executed and compared | 533 | Records result was normalized to `OperationOutcome` and diffed against Java. |
| Passed | 531 | Comparisons matching the normalized Java result. |
| Failed | 2 | `bp` and `jv-patient-bad`, described below. |

The two failures are JSON resources whose profile source is an XML file. An
earlier harness read every profile source as JSON, so those profiles silently
failed to load and both cases validated against the base spec — they counted as
passes because validation had not happened. Reading them correctly exposed real
divergences at that measurement epoch. The superseded 536/536 headline included both.

The archived lane used the following command. A new run measures the current
code and terminology service; it does not recreate the 23 July snapshot:

```sh
npm run conformance -- --tx-server https://tx-dev.fhir.org/r4 --output-file conformance-results/report-local.json
```

The terminology server is part of the lane, not an option: `ips-nz-pj` compares
LOINC display names and cannot pass without one. Running `--tx-server none`
scores the lane differently and does not reproduce this number.

Pre-filter exclusions:

| Reason | Count |
|---|---:|
| XML resources (adapter active; separate parity lane pending) | 299 |
| Non-R4/R5/R6 FHIR versions (`3.0`, `3.0.1`, `1.4`) | 47 |
| Unsupported modules: SHC, CDA, CDS Hooks, JSON5, XVer, DSIG, HL7 v2 | 68 |
| Disabled by upstream manifest (`use-test: false`) | 17 |
| No `java` baseline declared in the upstream manifest | 1 |
| Logical model test | 1 |

The only undeclared-baseline entry is `(default)/zzz`, an upstream
platform-specific teardown workaround rather than a validator comparison case.
The upstream manifest now declares
and resolves Java outcomes for the full 536-entry candidate set, so the former
baseline-resolution workarounds were no longer used in that snapshot. Earlier
documentation claimed all executable comparisons matched; the historical table
above records two failures. Neither statement is a current release certificate.

The historical 2026-05-03 `--include-baseline-backlog` discovery artifact is
retained for provenance, but it was measured against an older upstream manifest
and is not the current headline result.

Excluded tests are tracked separately so the headline score does not imply XML,
HL7 v2, CDA, CDS Hooks, DSIG, JSON5, SHC, or logical-model support.

### Why So Many Manifest Entries Are Not Counted

The HL7 manifest is broader than "validate one FHIR JSON resource and compare
the validator output." It also contains test assets for other formats,
protocols, historical versions, and adjacent standards. Counting those as
validator failures would make the metric less honest: it would mix unsupported
product scope with actual JSON resource validation correctness.

| Excluded class | Why it is not part of this score | What would be needed to include it |
|---|---|---|
| XML resources | The secure XML parser/normalizer now feeds the same object validator, but the 299 XML fixtures are not part of the JSON score. | Run XML fixtures with the emitted source locations against Java baselines and publish a separate XML lane. |
| CDA, HL7 v2, CDS Hooks, SHC, DSIG, JSON5, XVer | These are adjacent standards or special harnesses, not plain FHIR JSON resource validation. Some are transformation/signature/protocol tests rather than resource validation tests. | Build dedicated modules and dedicated conformance harnesses for each format/protocol. |
| Older FHIR versions (`3.0`, `3.0.1`, `1.4`) | The validator package targets R4, R5, and R6. Legacy STU3/DSTU-era behavior differs enough that it should not be silently mixed into the R4 score. | Add explicit legacy-version support and report it as a separate compatibility score. |
| Upstream-disabled tests | The upstream manifest marks them with `use-test: false`, so the reference suite itself does not treat them as active comparison cases. | Re-enable only if upstream enables them or if this project defines its own expected baseline. |
| Logical model tests | Logical models are not ordinary FHIR resource-instance validation cases. | Add logical-model validation support and a separate result category. |
| Missing Java baselines | The comparison metric is Java parity. Without an expected Java `OperationOutcome`, there is no objective diff target. | Generate and commit Java baselines, or define a Records-owned expected baseline with a different metric name. |
| `.fml` / `.ndjson` payloads | NDJSON has a bounded multi-resource loader; FML is a mapping-language input rather than a resource document. Neither belongs in the single-resource JSON score. | Publish a separate NDJSON lane; add an FML runner only if executable mapping becomes product scope. |

For that reason, the headline number should be read as:

> The archived 23 July 2026 run matched the Java validator on 531 of its 533
> executed FHIR JSON resource validation comparisons.

It should not be read as:

> Records implements every format, protocol, legacy version, and adjacent
> standard represented somewhere in the upstream manifest.

The archived spec dispatch report recorded 100% coverage for the R4 base package
constraints measured by `quality:spec-coverage`. Dispatch coverage measures
constraint routing, independently of validator parity or diagnostic correctness.

### MII 2026 Reference Scope

MII conformance is measured in a separate lane from the HL7
`FHIR/fhir-test-cases` score. The historical scoped MII-2026 reference run was
generated on 2026-07-23 against the official MII FHIR Validator container
`mii-fhir-validator:0.0.1-alpha.7`. It matches the
reference validator on 231/231 measured resources from the refreshed MII 2026
corpus under the `mii-2026-reference` profile scope and `mii-local-blaze`
terminology mode, with 22 classified skips: 12 corpus/profile-drift skips and
10 reference-terminology-incomplete skips. The run prewarmed 128/128
reference-scope profiles before executing the cases. The
source-repository report is
`conformance-results/mii-triangulation-2026-07-23.json`.

This is a scoped parity claim for the measured package-example corpus. It is
not an MII certification claim and does not imply full site-level MII
Must-Support readiness.

The full scope-expansion plan is tracked in
`docs/product/conformance-scope-roadmap.md` in the Records source repository.
The public `medvertical/records-fhir-validator` export includes the same
roadmap under `docs/conformance-scope-roadmap.md`.

### FHIR Schema Dual-Path Scope

FHIR Schema is being evaluated as a cleaner intermediate representation for
the same StructureDefinition semantics, not as a replacement for conformance
evidence. The current engine remains StructureDefinition-first. The FHIR Schema
graph path runs in parallel and is compared against both Records' current
StructureDefinition path and Java/reference `OperationOutcome` evidence where a
reference report exists.

The converter and graph executor are exposed through the experimental
`@records-fhir/validator/fhir-schema` subpath for evidence tooling and
dual-path experiments. This does not make the graph path the default runtime
validator.

The archived 23 July 2026 all-scope MII dual-path lane covers 555 real fixtures. Of those, 512
have Java/reference coverage through the attached Java CLI supplement
(`conformance-results/fhir-schema-reference-cli-supplement-all-2026-07-01.json`).
The final report is
`conformance-results/fhir-schema-dual-path-all-2026-07-23.json`.

The lane reports 418 clean cases, 71 exact Graph/Records comparable matches, 11
graph-only cases, 0 Records-only cases, 0 divergent cases, 55 missing-profile
cases, and 0 execution errors. The graph and Records paths match 104 and 92
normalized Java/reference issue keys respectively. Twelve normalized issue-key
gaps across the 11 graph-only cases are explicitly deferred because the
reference-slice discriminator requires an external target that is unavailable
to the standalone fixture; Records reports those slices as unverifiable instead
of declaring the resources invalid. That report recorded no other Java-confirmed
runtime gap within its measured comparison set; it does not certify the current
release.

Reference coverage is reported separately from graph-vs-Records correctness. The
remaining 43 reference-coverage gaps are fixtures without an explicit
`meta.profile`. The CLI
supplement is Java `OperationOutcome` evidence for expanding the dual-path lane;
it does not replace the official MII HTTP reference validator container for
headline MII parity claims.

The report classifies the remaining cases instead of hiding them in one score:
60 three-way-match cases, 25 local-engine-vs-reference-unconfirmed cases, 26
graph-only-unconfirmed cases, 43 no-profile cases, and 12
intentionally unmapped profile cases. The intentionally excluded classes are part
of the evidence model: unsupported or unmapped corpus profiles, fixtures without
an explicit profile, Java informational hints, and reference-runtime behavior
caused by unavailable terminology versions.

The open decision buckets are explicit. Shared local-vs-reference signals are
mostly `code.coding` slice cardinality, `category`/`category.coding` strictness,
and `value.code` pattern checks. Graph-only unconfirmed signals are
`category.coding` slice cardinality, oncology extension fixed-value strictness,
one masked-identifier child cardinality case, and single required/forbidden
`code.coding` slice-cardinality cases. These remain visible until
Java/reference coverage or an explicit product decision promotes them into
runtime behavior.

This lane is therefore an implementation-reduction and convergence signal. It
does not broaden the public headline parity claim beyond the explicitly measured
FHIR JSON comparison lanes.

The stored-report gate for this archived lane is:

```bash
npm run quality:fhir-schema-gate -- \
  --report conformance-results/fhir-schema-dual-path-all-2026-07-23.json
```

It fails only on hard convergence regressions: execution errors, Records-only
cases, divergent cases, Java-confirmed Records runtime gaps, Java-confirmed graph
path gaps, and comparable Java/reference issues missed by both local paths.

## License

Apache-2.0 for this package. The surrounding Records application remains proprietary and is licensed separately.

The bundled UN-M49 provider rows come from [FHIRsmith](https://github.com/HealthIntersections/FHIRsmith/blob/0ecadbdeabbf278a45e7e1eb4b1ce15e555de61f/tx/cs/cs-areacode.js) under the [BSD 3-Clause license](./LICENSE.FHIRsmith). The snapshot records the original source revision and row hashes.
