# Contributing to Records FHIR Validator

Thank you for your interest in contributing to **Records FHIR Validator** (`@records-fhir/validator` and `@records-fhir/validation-types`).

## Prerequisites & Local Setup

- **Node.js:** `>= 22.0.0` (see [`.nvmrc`](./.nvmrc), currently `26.14.0`)
- **Package Manager:** `npm` (`package-lock.json` / `npm@11.19.0`)
- **Workspaces:** Monorepo containing `packages/validation-types` and `packages/validator`

```bash
git clone https://github.com/medvertical/records-fhir-validator.git
cd records-fhir-validator
npm ci
```

### Common Scripts (from `package.json`)

- **Build all workspaces:** `npm run build`
- **Typecheck all workspaces:** `npm run typecheck`
- **Run test suite (Vitest + fixture preparation):** `npm test`
- **Dry-run package tarballs:** `npm run pack:dry`
- **OSS boundary & smoke checks:** `npm run oss:audit-validator` and `npm run oss:smoke-validator`

## Core Contribution Rules

1. **Zero-PHI Policy (Strict):** Never include real patient data or Protected Health Information (PHI) in issues, pull requests, commit messages, or test fixtures. All FHIR examples and regression fixtures must be 100% synthetic.
2. **Specification-Backed Conformance:** Changes affecting FHIR R4/R4B/R5/R6 validation semantics, profile slicing, FHIRPath evaluation, or terminology bindings must reference the relevant HL7 FHIR specification section or Implementation Guide rule and include deterministic unit/regression tests.
3. **Focused Pull Requests:** Keep PRs scoped to a single fix or capability and ensure `npm run build`, `npm run typecheck`, and `npm test` pass before opening a PR.
4. **Hand-Authored, Auditable Code:** Contributions must be clean, well-typed TypeScript understood and verified by the author against deterministic test cases.

## Reporting Bugs & Conformance Discrepancies

When opening an issue, please include:

- `@records-fhir/validator` version and Node.js version
- Target FHIR version (`R4`, `R4B`, `R5`, or `R6`) and profile URL / Implementation Guide package name & version (if applicable)
- A minimal, 100% synthetic FHIR JSON, XML, or NDJSON fixture reproducing the issue
- Actual vs. expected `OperationOutcome` (and reference output from the HL7 Java Validator, if available)

## Security Issues

**Do not report security vulnerabilities via public GitHub issues.** Please follow our coordinated disclosure process in [`SECURITY.md`](./SECURITY.md).

## License

By contributing to this repository, you agree that your contributions will be licensed under the **Apache License 2.0** (see [`LICENSE`](./LICENSE)).
