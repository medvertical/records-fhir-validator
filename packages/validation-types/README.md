# @records-fhir/validation-types

Shared TypeScript types and schemas for the Records FHIR validation domain.

This package contains pure validation-engine issue, settings, strictness, severity, aspect, and static fix-suggestion contracts. It has no database, server, client, or validator runtime dependency.

Records-platform DTOs, curated program presets (MII/EHDS), and commercial workflow types live outside this package in the private Records application.

This package is part of the open-source `medvertical/records-fhir-validator` surface. The Records product itself remains commercial closed source.

## Repository Boundary

This package is safe to publish with the validator because it contains only
validation-domain contracts:

- Validation issues, identity, and provenance contracts.
- Pure engine validation settings (`EngineValidationSettings`) and strictness types.
- Aspect and severity enums.
- Advisor rule and static fix-suggestion metadata.
- Explicitly scoped CLI↔Records wire subpaths (`./validation/finding-verification`, `./workflows/fsh-project-review`).

It must not depend on Records application modules, database schema, server
routes, React components, or commercial workflow code.

## Install

```sh
npm install @records-fhir/validation-types
```

## Usage

```ts
import type { EngineValidationSettings, ValidationIssue } from '@records-fhir/validation-types';
```

Subpath imports are exported for stable type boundaries, for example:

```ts
import type { EngineValidationSettings } from '@records-fhir/validation-types/validation/settings';
```

## Development

```sh
npm run typecheck --workspace @records-fhir/validation-types
npm run build --workspace @records-fhir/validation-types
npm run pack:dry --workspace @records-fhir/validation-types
```

## License

Apache-2.0.
