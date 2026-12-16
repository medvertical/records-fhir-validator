import { randomUUID } from 'node:crypto';
import type { ValidationIssue } from '@records-fhir/validation-types';
import { mapToHl7IssueType } from '../core/operation-outcome-converter.js';

export const MAX_INFERNO_ENVELOPE_BYTES = 32 * 1024 * 1024;
export const MAX_INFERNO_ENVELOPE_FILES = 512;
export const MAX_INFERNO_ENVELOPE_IGS = 256;
export const MAX_INFERNO_ENVELOPE_PROFILES = 256;

const MAX_IG_SPEC_LENGTH = 256;
const MAX_PROFILE_URL_LENGTH = 512;
const MAX_FILE_NAME_LENGTH = 255;
const MAX_ERROR_TEXT_LENGTH = 200;
const SAFE_SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface InfernoValidationEnvelopeFile {
  fileName: string;
  fileContent: string;
  fileType: 'json' | 'xml';
}

export interface InfernoValidationEnvelopeRequest {
  fhirVersion: 'R4' | 'R5';
  igs: string[];
  profiles: string[];
  allowExampleUrls?: boolean;
  sessionId: string;
  files: InfernoValidationEnvelopeFile[];
}

export interface InfernoValidationEnvelopeLimits {
  maxBytes?: number;
  maxFiles?: number;
  maxIgs?: number;
  maxProfiles?: number;
}

export interface InfernoValidationEnvelopeIssue {
  level: 'FATAL' | 'ERROR' | 'WARNING' | 'INFORMATION';
  type: string;
  location: string;
  message: string;
  messageId?: string;
}

export interface InfernoValidationEnvelopeResponse {
  outcomes: Array<{
    fileInfo: { fileName: string; fileContent: string; fileType: 'json' | 'xml' };
    issues: InfernoValidationEnvelopeIssue[];
  }>;
  sessionId: string;
}

function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isControlCode(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

function hasControlChars(text: string): boolean {
  for (const ch of text) {
    if (isControlCode(ch.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

function stripControlChars(text: string): string {
  return [...text].filter(ch => !isControlCode(ch.codePointAt(0) ?? 0)).join('');
}

function hasTraversalPath(fileName: string): boolean {
  if (fileName.startsWith('/') || fileName.includes('\\') || /^[A-Za-z]:/.test(fileName)) return true;
  return fileName.split('/').some(segment => segment === '..');
}

function sanitizeEnvelopeFileName(raw: unknown, index: number, rejectTraversal: boolean): string {
  if (raw !== undefined && typeof raw !== 'string') {
    throw badRequest(`Invalid fileName at filesToValidate[${index}].`);
  }
  const cleaned = typeof raw === 'string'
    ? stripControlChars(raw).trim().slice(0, MAX_FILE_NAME_LENGTH)
    : '';
  if (!cleaned) return `resource-${index + 1}.json`;
  if (hasTraversalPath(cleaned)) {
    if (rejectTraversal) throw badRequest(`Invalid fileName at filesToValidate[${index}].`);
    const base = cleaned.replace(/\\/g, '/').split('/').filter(seg => seg && seg !== '.' && seg !== '..').at(-1);
    return base && !/^[A-Za-z]:/.test(base) ? base : `resource-${index + 1}.json`;
  }
  return cleaned;
}

function parseSessionId(raw: unknown): string {
  if (raw === undefined || raw === null) return randomUUID();
  if (typeof raw !== 'string') throw badRequest('Invalid sessionId in validation envelope.');
  const trimmed = raw.trim();
  if (!trimmed) return randomUUID();
  if (!SAFE_SESSION_ID.test(trimmed) || trimmed.includes('..')) {
    throw badRequest('Invalid sessionId in validation envelope.');
  }
  return trimmed;
}

function redactUntrustedPinError(error: unknown, rawIg: string): string {
  if (!(error instanceof Error) || !error.message) return 'Rejected unsafe IG package pin.';
  let message = stripControlChars(error.message);
  for (const needle of [rawIg, rawIg.trim()]) {
    if (needle) message = message.split(needle).join('[redacted]');
  }
  return message.slice(0, MAX_ERROR_TEXT_LENGTH) || 'Rejected unsafe IG package pin.';
}

function parseEnvelopeContext(
  context: Record<string, unknown>,
  validatePin: (raw: string) => { id: string; version: string; pin: string },
  limits: Required<InfernoValidationEnvelopeLimits>,
): { fhirVersion: 'R4' | 'R5'; igs: string[]; profiles: string[]; allowExampleUrls?: boolean } {
  if (context.igs !== undefined && !Array.isArray(context.igs)) {
    throw badRequest('Invalid IG pin in validation context.');
  }
  const rawIgs = Array.isArray(context.igs) ? context.igs : [];
  if (rawIgs.length > limits.maxIgs) {
    throw badRequest('Inferno validation envelope exceeds maximum IG count.');
  }
  const igs: string[] = [];
  for (const rawIg of rawIgs) {
    if (typeof rawIg !== 'string' || !rawIg.trim() || rawIg.length > MAX_IG_SPEC_LENGTH || hasControlChars(rawIg)) {
      throw badRequest('Invalid IG pin in validation context.');
    }
    try {
      igs.push(validatePin(rawIg).pin);
    } catch (error) {
      throw badRequest(redactUntrustedPinError(error, rawIg));
    }
  }

  if (context.profiles !== undefined && !Array.isArray(context.profiles)) {
    throw badRequest('Invalid profiles list in validation context.');
  }
  const rawProfiles = Array.isArray(context.profiles) ? context.profiles : [];
  if (rawProfiles.length > limits.maxProfiles) {
    throw badRequest('Inferno validation envelope exceeds maximum profile count.');
  }
  const profiles: string[] = [];
  for (const entry of rawProfiles) {
    if (typeof entry !== 'string') throw badRequest('Invalid profile canonical in validation context.');
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_PROFILE_URL_LENGTH || hasControlChars(trimmed)) {
      throw badRequest('Invalid profile canonical in validation context.');
    }
    profiles.push(trimmed);
  }

  const sv = typeof context.sv === 'string' ? context.sv.trim() : '';
  const fhirVersion: 'R4' | 'R5' = sv.startsWith('5.') ? 'R5' : 'R4';
  const allowExampleUrls = typeof context.allowExampleUrls === 'boolean' ? context.allowExampleUrls : undefined;
  return { fhirVersion, igs, profiles, allowExampleUrls };
}

function parseEnvelopeFiles(rawFiles: unknown[], maxFiles: number): InfernoValidationEnvelopeFile[] {
  if (rawFiles.length === 0) {
    throw badRequest('Inferno validation envelope requires at least one entry in filesToValidate.');
  }
  if (rawFiles.length > maxFiles) {
    throw badRequest('Inferno validation envelope exceeds maximum file count.');
  }
  return rawFiles.map((entry, idx) => {
    const rec = asRecord(entry);
    if (!rec || typeof rec.fileContent !== 'string' || !rec.fileContent.trim()) {
      throw badRequest(`Invalid fileContent at filesToValidate[${idx}].`);
    }
    const fileName = sanitizeEnvelopeFileName(rec.fileName, idx, true);
    if (rec.fileType !== undefined && typeof rec.fileType !== 'string') {
      throw badRequest(`Invalid fileType at filesToValidate[${idx}].`);
    }
    const explicitType = typeof rec.fileType === 'string' ? rec.fileType.trim().toLowerCase() : '';
    if (explicitType !== '' && explicitType !== 'json' && explicitType !== 'xml') {
      throw badRequest(`Invalid fileType at filesToValidate[${idx}].`);
    }
    const fileType: 'json' | 'xml' = explicitType === 'xml' || (explicitType === '' && rec.fileContent.trimStart().startsWith('<'))
      ? 'xml'
      : 'json';
    return { fileName, fileContent: rec.fileContent, fileType };
  });
}

/**
 * Parse an ONC Inferno Core (`cliContext` / `validationContext` + `filesToValidate`)
 * request body. Returns `null` for raw FHIR payloads so the legacy
 * OperationOutcome endpoint continues to work identically.
 */
export function parseInfernoValidationEnvelope(
  rawBody: string,
  validatePin: (raw: string) => { id: string; version: string; pin: string },
  limits: InfernoValidationEnvelopeLimits = {},
): InfernoValidationEnvelopeRequest | null {
  const resolvedLimits: Required<InfernoValidationEnvelopeLimits> = {
    maxBytes: limits.maxBytes ?? MAX_INFERNO_ENVELOPE_BYTES,
    maxFiles: limits.maxFiles ?? MAX_INFERNO_ENVELOPE_FILES,
    maxIgs: limits.maxIgs ?? MAX_INFERNO_ENVELOPE_IGS,
    maxProfiles: limits.maxProfiles ?? MAX_INFERNO_ENVELOPE_PROFILES,
  };
  if (typeof rawBody !== 'string') return null;
  if (Buffer.byteLength(rawBody, 'utf8') > resolvedLimits.maxBytes) {
    throw badRequest('Inferno validation envelope exceeds maximum byte limit.');
  }
  if (!rawBody.trimStart().startsWith('{')) return null;
  let parsed: Record<string, unknown> | null;
  try {
    parsed = asRecord(JSON.parse(rawBody));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed.resourceType === 'string') return null;

  const hasEnvelopeKey = Object.hasOwn(parsed, 'filesToValidate')
    || Object.hasOwn(parsed, 'validationContext')
    || Object.hasOwn(parsed, 'cliContext');
  if (!hasEnvelopeKey) return null;

  if (!Array.isArray(parsed.filesToValidate)) {
    throw badRequest('Inferno validation envelope requires a filesToValidate array.');
  }
  const rawContext = Object.hasOwn(parsed, 'validationContext') && parsed.validationContext !== undefined
    ? parsed.validationContext
    : Object.hasOwn(parsed, 'cliContext')
      ? parsed.cliContext
      : undefined;
  const context = asRecord(rawContext);
  if (!context) {
    throw badRequest('Inferno validation envelope requires validationContext or cliContext.');
  }

  const { fhirVersion, igs, profiles, allowExampleUrls } = parseEnvelopeContext(context, validatePin, resolvedLimits);
  const sessionId = parseSessionId(Object.hasOwn(parsed, 'sessionId') ? parsed.sessionId : undefined);
  const files = parseEnvelopeFiles(parsed.filesToValidate, resolvedLimits.maxFiles);
  return { fhirVersion, igs, profiles, allowExampleUrls, sessionId, files };
}

function toInfernoLevel(severity: ValidationIssue['severity']): InfernoValidationEnvelopeIssue['level'] {
  const upper = String(severity).toUpperCase();
  if (upper === 'FATAL' || upper === 'ERROR' || upper === 'WARNING') return upper;
  return 'INFORMATION';
}

/**
 * Format validation findings into the `validator-wrapper` JSON response consumed by
 * `inferno-core`'s `get_issues_from_validator_response`. Never echoes clinical payloads.
 */
export function toInfernoValidationResponse(
  outcomes: ReadonlyArray<{ fileName: string; fileType: 'json' | 'xml'; issues: ValidationIssue[] }>,
  sessionId: string,
): InfernoValidationEnvelopeResponse {
  const safeSessionId = SAFE_SESSION_ID.test(sessionId) && !sessionId.includes('..')
    ? sessionId
    : randomUUID();
  return {
    outcomes: outcomes.map((item, idx) => ({
      fileInfo: {
        fileName: sanitizeEnvelopeFileName(item.fileName, idx, false),
        fileContent: '',
        fileType: item.fileType === 'xml' ? 'xml' : 'json',
      },
      issues: item.issues.map(issue => ({
        level: toInfernoLevel(issue.severity),
        type: mapToHl7IssueType(issue.code).toUpperCase().replace(/-/g, ''),
        location: issue.path || issue.expression || 'unknown',
        message: issue.message,
        ...(issue.code ? { messageId: issue.code } : {}),
      })),
    })),
    sessionId: safeSessionId,
  };
}
