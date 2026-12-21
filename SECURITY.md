# Security Policy

## Supported Versions

Security fixes are released for the latest minor release line of `@records-fhir/validator` (currently `0.16.x`). Users on earlier `0.x` releases should upgrade to the latest published version on npm.

| Version | Supported |
| ------- | ------------------ |
| 0.16.x  | :white_check_mark: |
| < 0.16  | :x:                |

## Reporting a Vulnerability

**Please do not open a public GitHub issue for suspected security vulnerabilities.**

Report vulnerabilities privately through one of the following channels:

1. **GitHub Private Vulnerability Reporting (preferred):** Submit a private advisory via [GitHub Security Advisories](https://github.com/medvertical/records-fhir-validator/security/advisories/new).
2. **Email:** Send details to **`sheydin@medvertical.com`** with the subject line:
   `[SECURITY] @records-fhir/validator: <short summary>`

### Zero-PHI Rule

Never include real Protected Health Information (PHI) or real patient data in vulnerability reports, logs, or reproduction payloads. Always use 100% synthetic HL7 FHIR fixtures.

### What to Include

- Affected package/version (`@records-fhir/validator`, `@records-fhir/validation-types`, or GitHub Action tag) and Node.js version
- Minimal synthetic reproduction payload or test case
- Expected vs. actual behavior and potential impact

## Scope & Security Focus Areas

We especially welcome reports affecting:

- **Untrusted HL7 FHIR JSON/XML/NDJSON parsing:** XML entity expansion / DoS, prototype pollution, or unhandled parser crashes on malformed inputs
- **`.tgz` FHIR Implementation Guide package loading & extraction:** Path traversal (tar-slip), symlink escapes, or decompression bombs
- **FHIRPath & regex evaluation:** Denial of service (ReDoS) or unbounded recursion/memory growth
- **Validation bypasses:** Cases where non-conformant or unsafe clinical payloads silently pass validation or return misleading `OperationOutcome` results
- **Dependency & release supply-chain integrity:** Vulnerable transitive dependencies, npm package integrity, or GitHub Action workflow security

## Response & Disclosure Timeline

- **Initial acknowledgement:** Within **48 hours** of receipt
- **Triage & remediation plan:** Severity assessment and target fix timeline within **7 days**
- **Coordinated disclosure:** Once a patched release is published to npm, we will publish a GitHub Security Advisory and credit the reporter (unless anonymity is requested).
