import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { FhirInputLimits } from './input/fhir-input-types.js';
import { parseJsonWithNumberSources } from './input/fhir-json-input.js';

export interface FhirResourceLike {
  resourceType: string;
}

export interface StreamedNdjsonRecord {
  resource: FhirResourceLike;
  lineNumber: number;
  recordIndex: number;
  rawLine: string;
}

const DEFAULT_MAX_LINE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_RECORDS = 100_000;

function positiveLimit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0 ? (value as number) : fallback;
}

export async function* streamFhirNdjsonFile(
  file: string,
  limits: FhirInputLimits = {},
): AsyncGenerator<StreamedNdjsonRecord> {
  const maxLineBytes = positiveLimit(limits.maxLineBytes, DEFAULT_MAX_LINE_BYTES);
  const maxRecords = positiveLimit(limits.maxRecords, DEFAULT_MAX_RECORDS);
  const maxBytes = Number.isSafeInteger(limits.maxBytes) && (limits.maxBytes ?? 0) > 0
    ? (limits.maxBytes as number)
    : undefined;

  const stream = createReadStream(file, 'utf8');
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  let lineNumber = 0;
  let recordCount = 0;
  let totalBytes = 0;

  try {
    for await (const rawLine of rl) {
      lineNumber++;
      const line = lineNumber === 1 ? rawLine.replace(/^\uFEFF/, '') : rawLine;
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (maxBytes !== undefined) {
        totalBytes += lineBytes + (lineNumber > 1 ? 1 : 0);
        if (totalBytes > maxBytes) {
          throw new Error('FHIR NDJSON input exceeded byte limit');
        }
      }
      if (!line.trim()) {
        throw new Error(`FHIR NDJSON line ${lineNumber} is empty`);
      }
      if (lineBytes > maxLineBytes) {
        throw new Error(`FHIR NDJSON line ${lineNumber} exceeded byte limit`);
      }
      if (recordCount >= maxRecords) {
        throw new Error('FHIR NDJSON input exceeded record limit');
      }
      let parsed: unknown;
      try {
        parsed = parseJsonWithNumberSources(line);
      } catch {
        throw new Error(`FHIR NDJSON line ${lineNumber} is not valid JSON`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`FHIR NDJSON line ${lineNumber} must contain a JSON object`);
      }
      const resource = parsed as Record<string, unknown>;
      if (typeof resource.resourceType !== 'string' || !resource.resourceType.trim()) {
        throw new Error(`FHIR NDJSON line ${lineNumber} is missing resourceType`);
      }
      const recordIndex = recordCount++;
      yield {
        resource: resource as unknown as FhirResourceLike,
        lineNumber,
        recordIndex,
        rawLine: line,
      };
    }

    if (recordCount === 0) {
      throw new Error('FHIR NDJSON input contains no resources');
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}
