import { createHash } from 'node:crypto';

/** Stable one-way correlation handle for a profile canonical. */
export function profileCanonicalMetadata(canonicalUrl: string, version?: string): {
  profileRef: string;
} {
  return { profileRef: fingerprint(`${canonicalUrl}|${version ?? ''}`) };
}

/** Stable one-way correlation handle for a resource without exposing its ID. */
export function operationalResourceReference(
  resourceType: string | undefined,
  id: string | undefined,
): { resourceRef: string } {
  return { resourceRef: fingerprint(`${resourceType ?? 'Unknown'}/${id ?? 'unknown'}`) };
}

/** Correlates terminology targets and codes without exporting clinical data. */
export function terminologyTargetMetadata(...parts: Array<string | undefined>): {
  terminologyRef: string;
} {
  return { terminologyRef: fingerprint(parts.map(part => part ?? '').join('|')) };
}

/** Generic one-way handle for attacker-controlled or tenant-specific values. */
export function sensitiveValueMetadata(...parts: Array<string | undefined>): {
  sensitiveRef: string;
} {
  return { sensitiveRef: fingerprint(parts.map(part => part ?? '').join('|')) };
}

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/** Preserve the first rejection without releasing an owner's still-running children. */
export async function awaitAllDrained<T>(tasks: readonly Promise<T>[]): Promise<T[]> {
  try {
    return await Promise.all(tasks);
  } finally {
    await Promise.allSettled(tasks);
  }
}

export function getErrorMessage(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return 'Unknown error';
  }
}

export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(getErrorMessage(error));
}

export const MAX_FHIR_OBJECT_NODES = 20_000;

export type FhirObjectTraversalScope = 'reference' | 'contained-resource';

/** Prevent bounded object walks from silently returning partial evidence. */
export function assertFhirObjectTraversalCapacity(
  processedNodes: number,
  scope: FhirObjectTraversalScope,
): void {
  if (processedNodes < MAX_FHIR_OBJECT_NODES) return;
  throw Object.assign(
    new Error(`FHIR ${scope} traversal exceeded the supported object limit`),
    { code: 'FHIR_TRAVERSAL_LIMIT' },
  );
}

const OPERATIONAL_FAILURE_SUFFIX =
  'could not be completed because the validator encountered an operational error.';

/**
 * Builds a user-visible validation failure message without exposing the
 * underlying exception. The operation label must be controlled by the caller
 * and must never contain resource data, URLs, credentials, or exception text.
 */
export function createSafeValidationFailureMessage(operation: string): string {
  return `${operation} ${OPERATIONAL_FAILURE_SUFFIX}`;
}

/**
 * Bounded diagnostics for logs and issue details. Exception messages and
 * stacks may contain credentials, local paths, URLs, or attacker-controlled
 * response bodies, so validation boundaries expose only a fixed category.
 */
export function validationFailureMetadata(error: unknown): {
  failureKind: 'abort' | 'range' | 'syntax' | 'type' | 'unknown';
  failureOrigin?: string;
} {
  const failureOrigin = safeFailureOrigin(error);
  if (error instanceof SyntaxError) return { failureKind: 'syntax', ...failureOrigin };
  if (error instanceof TypeError) return { failureKind: 'type', ...failureOrigin };
  if (error instanceof RangeError) return { failureKind: 'range', ...failureOrigin };
  if (
    error
    && typeof error === 'object'
    && (error as { name?: unknown }).name === 'AbortError'
  ) {
    return { failureKind: 'abort', ...failureOrigin };
  }
  return { failureKind: 'unknown', ...failureOrigin };
}

/**
 * Preserve a code-owned stack location without logging exception messages,
 * absolute paths, URLs, credentials, or resource data.
 */
function safeFailureOrigin(error: unknown): { failureOrigin?: string } {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return {};

  for (const line of error.stack.split('\n').slice(1)) {
    const normalized = line.replaceAll('\\', '/');
    const match = normalized.match(
      /(?:packages\/validator\/(?:src|dist)|(?:dist\/server\/)?server)\/([A-Za-z0-9_./-]+\.[jt]s):(\d+)(?::\d+)?/,
    );
    if (match) {
      return { failureOrigin: `${match[1]}:${match[2]}` };
    }
  }
  return {};
}
