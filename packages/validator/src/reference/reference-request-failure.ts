export interface ReferenceRequestFailure {
  message: string;
  metadata: {
    errorType: 'error' | 'non-error';
    errorCode?: string;
    status?: number;
  };
}

const timeoutCodes = new Set(['ETIMEDOUT', 'ECONNABORTED', 'ABORT_ERR']);

function extractHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const response = (error as { response?: unknown }).response;
  const raw = response && typeof response === 'object'
    ? (response as { status?: unknown }).status
    : (error as { status?: unknown }).status;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw < 600
    ? raw
    : undefined;
}

/** Classify request failures without exposing exception messages or target URLs. */
export function classifyReferenceRequestFailure(error: unknown): ReferenceRequestFailure {
  const rawCode = error && typeof error === 'object'
    ? (error as { code?: unknown }).code
    : undefined;
  const errorCode = typeof rawCode === 'string' && /^[A-Z0-9_-]{1,64}$/.test(rawCode)
    ? rawCode
    : undefined;
  const status = extractHttpStatus(error);
  const message = timeoutCodes.has(errorCode ?? '')
    ? 'Reference target request timed out'
    : errorCode === 'ENOTFOUND'
      ? 'Reference target could not be resolved'
      : errorCode === 'ECONNREFUSED'
        ? 'Reference target refused the connection'
        : 'Reference target request failed';
  return {
    message,
    metadata: {
      errorType: error instanceof Error ? 'error' : 'non-error',
      ...(errorCode ? { errorCode } : {}),
      ...(status !== undefined ? { status } : {}),
    },
  };
}
