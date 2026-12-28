import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseCompiledValidationPack, type CompiledDependencyList, type CompiledMessageTransform, type CompiledPackageRef, type CompiledValidationPack } from './compiled-validation-pack-schema.js';
import { materializePackPackageView, sha256Buffer, storePackageArchive, type MaterializedPackView, type StoredPackageArtifact } from './content-addressed-package-store.js';
import { extractZipEntries } from './minimal-zip-reader.js';

const DEFAULT_MAX_YAML_BYTES = 4 * 1024 * 1024;
const MAX_CONFIG_YAML_BYTES = 1 * 1024 * 1024;
const MAX_YAML_LINES = 50_000;
const MAX_YAML_DEPTH = 32;
const MAX_STRUCTURE_DEFINITION_BYTES = 10 * 1024 * 1024;
const MAX_JAR_ZIP_ENTRIES = 65_534;
const SAFE_MODULE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DOUBLE_QUOTE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"', '\\': '\\', '/': '/', ' ': ' ', n: '\n', r: '\r', t: '\t', '0': '\0', b: '\b', f: '\f',
};

export interface StrictYamlParseOptions {
  label?: string;
  maxBytes?: number;
}

interface YamlCursor {
  readonly lines: readonly string[];
  index: number;
  readonly label: string;
}

function defineOwn<T extends object>(target: T, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function setSafeProperty(target: Record<string, unknown>, key: string, value: unknown, label: string, lineNo: number): void {
  if (FORBIDDEN_OBJECT_KEYS.has(key)) throw new Error(`Unsafe mapping key in ${label} at line ${lineNo}`);
  if (key === '<<') throw new Error(`Unsupported YAML merge key in ${label} at line ${lineNo}`);
  defineOwn(target, key, value);
}

function sanitizeJsonValue(value: unknown, label: string, depth = 0): unknown {
  if (depth > MAX_YAML_DEPTH) throw new Error(`${label} exceeds maximum nesting depth`);
  if (Array.isArray(value)) return value.map(item => sanitizeJsonValue(item, label, depth + 1));
  if (value !== null && typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      setSafeProperty(clean, key, sanitizeJsonValue(entry, label, depth + 1), label, 1);
    }
    return clean;
  }
  return value;
}

function countLeadingSpaces(line: string, label: string, lineNo: number): number {
  let idx = 0;
  while (idx < line.length) {
    if (line[idx] === ' ') idx++;
    else if (line[idx] === '\t') throw new Error(`Invalid tab indentation in ${label} at line ${lineNo}`);
    else break;
  }
  return idx;
}

function stripUnquotedComment(text: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let idx = 0; idx < text.length; idx++) {
    const ch = text[idx];
    if (inDouble) {
      if (ch === '\\') idx++;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === '\'' && text[idx + 1] === '\'') idx++;
      else if (ch === '\'') inSingle = false;
    } else if (ch === '"') inDouble = true;
    else if (ch === '\'') inSingle = true;
    else if (ch === '#' && (idx === 0 || text[idx - 1] === ' ' || text[idx - 1] === '\t')) {
      return text.slice(0, idx).trimEnd();
    }
  }
  return text.trimEnd();
}

function isIgnorableLine(line: string): boolean {
  let idx = 0;
  while (idx < line.length && (line[idx] === ' ' || line[idx] === '\t')) idx++;
  return idx === line.length || line[idx] === '#';
}
function isDocMarker(trimmed: string, marker: '---' | '...'): boolean {
  return trimmed === marker || trimmed.startsWith(`${marker} `) || trimmed.startsWith(`${marker}\t`);
}
function isSequenceLine(content: string): boolean {
  return content === '-' || content.startsWith('- ') || content.startsWith('-\t');
}
function assertNoForbiddenPrefix(token: string, label: string, lineNo: number): void {
  if (token.startsWith('!')) throw new Error(`Unsupported YAML tag in ${label} at line ${lineNo}`);
  if (token.startsWith('&') || token.startsWith('*')) throw new Error(`Unsupported YAML anchor or alias in ${label} at line ${lineNo}`);
}

function nextMeaningfulLine(cursor: YamlCursor): { index: number; indent: number; content: string } | null {
  while (cursor.index < cursor.lines.length) {
    const rawLine = cursor.lines[cursor.index];
    if (isIgnorableLine(rawLine)) { cursor.index++; continue; }
    const lineNo = cursor.index + 1;
    const indent = countLeadingSpaces(rawLine, cursor.label, lineNo);
    const content = rawLine.slice(indent);
    const stripped = indent === 0 ? stripUnquotedComment(content) : '';
    if (indent === 0 && isDocMarker(stripped, '...')) { cursor.index = cursor.lines.length; return null; }
    if (indent === 0 && isDocMarker(stripped, '---')) throw new Error(`Multiple YAML documents are not supported in ${cursor.label} at line ${lineNo}`);
    return { index: cursor.index, indent, content };
  }
  return null;
}

function decodeDoubleQuoteEscape(line: string, slashIndex: number, label: string, lineNo: number): { text: string; nextIndex: number } {
  const esc = line[slashIndex + 1];
  if (esc !== undefined && Object.hasOwn(DOUBLE_QUOTE_ESCAPES, esc)) {
    return { text: DOUBLE_QUOTE_ESCAPES[esc], nextIndex: slashIndex + 2 };
  }
  if (esc === 'u' || esc === 'x') {
    const width = esc === 'u' ? 4 : 2;
    const hex = line.slice(slashIndex + 2, slashIndex + 2 + width);
    if (hex.length !== width || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new Error(`Invalid hex escape in ${label} at line ${lineNo}`);
    }
    return { text: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: slashIndex + 2 + width };
  }
  throw new Error(`Unsupported escape sequence in ${label} at line ${lineNo}`);
}

function scanQuotedLineSegment(line: string, startPos: number, quote: '"' | '\'', label: string, lineNo: number): {
  closed: boolean;
  escapedLineBreak: boolean;
  segment: string;
  lastUnescapedLength: number;
  nextIndex: number;
} {
  let pos = startPos;
  let segment = '';
  let lastUnescapedLength = 0;
  while (pos < line.length) {
    const ch = line[pos];
    if (quote === '"') {
      if (ch === '"') return { closed: true, escapedLineBreak: false, segment, lastUnescapedLength, nextIndex: pos + 1 };
      if (ch === '\\') {
        if (pos + 1 === line.length) return { closed: false, escapedLineBreak: true, segment, lastUnescapedLength, nextIndex: line.length };
        const decoded = decodeDoubleQuoteEscape(line, pos, label, lineNo);
        segment += decoded.text;
        lastUnescapedLength = segment.length;
        pos = decoded.nextIndex;
        continue;
      }
    } else if (ch === '\'') {
      if (line[pos + 1] === '\'') {
        segment += '\'';
        lastUnescapedLength = segment.length;
        pos += 2;
        continue;
      }
      return { closed: true, escapedLineBreak: false, segment, lastUnescapedLength, nextIndex: pos + 1 };
    }
    segment += ch;
    pos++;
  }
  return { closed: false, escapedLineBreak: false, segment, lastUnescapedLength, nextIndex: line.length };
}

function parseQuotedScalarFromCursor(cursor: YamlCursor, startCol: number, quote: '"' | '\''): string {
  const startLineNo = cursor.index + 1;
  let line = cursor.lines[cursor.index];
  let pos = startCol + 1;
  let result = '';

  while (true) {
    const scanned = scanQuotedLineSegment(line, pos, quote, cursor.label, cursor.index + 1);
    if (scanned.closed) {
      const trailing = line.slice(scanned.nextIndex).trimStart();
      if (trailing.length > 0 && !trailing.startsWith('#')) {
        throw new Error(`Unexpected trailing tokens in ${cursor.label} at line ${cursor.index + 1}`);
      }
      cursor.index++;
      return result + scanned.segment;
    }
    if (scanned.escapedLineBreak) {
      result += scanned.segment;
      cursor.index++;
      if (cursor.index >= cursor.lines.length) {
        throw new Error(`Unterminated quoted string in ${cursor.label} at line ${startLineNo}`);
      }
      line = cursor.lines[cursor.index];
      pos = countLeadingSpaces(line, cursor.label, cursor.index + 1);
      continue;
    }
    result += scanned.segment.slice(0, scanned.lastUnescapedLength)
      + scanned.segment.slice(scanned.lastUnescapedLength).replace(/[ \t]+$/, '');
    let blankLines = 0;
    cursor.index++;
    while (cursor.index < cursor.lines.length && /^[ \t]*$/.test(cursor.lines[cursor.index])) {
      blankLines++;
      cursor.index++;
    }
    if (cursor.index >= cursor.lines.length) {
      throw new Error(`Unterminated quoted string in ${cursor.label} at line ${startLineNo}`);
    }
    result += blankLines > 0 ? '\n'.repeat(blankLines) : ' ';
    line = cursor.lines[cursor.index];
    pos = countLeadingSpaces(line, cursor.label, cursor.index + 1);
  }
}

function parseSingleLineQuotedToken(text: string, start: number, quote: '"' | '\'', label: string, lineNo: number): { value: string; nextIndex: number } {
  const scanned = scanQuotedLineSegment(text, start + 1, quote, label, lineNo);
  if (!scanned.closed) throw new Error(`Unterminated quoted token in ${label} at line ${lineNo}`);
  return { value: scanned.segment, nextIndex: scanned.nextIndex };
}

function splitMappingEntry(content: string, label: string, lineNo: number): { key: string; afterColonOffset: number } | null {
  if (!content || content.startsWith('[') || content.startsWith('{')) return null;
  if (content.startsWith('"') || content.startsWith('\'')) {
    const parsed = parseSingleLineQuotedToken(content, 0, content[0] as '"' | '\'', label, lineNo);
    let idx = parsed.nextIndex;
    while (idx < content.length && (content[idx] === ' ' || content[idx] === '\t')) idx++;
    if (content[idx] !== ':') return null;
    const after = content[idx + 1];
    return after === undefined || after === ' ' || after === '\t'
      ? { key: parsed.value, afterColonOffset: idx + 1 }
      : null;
  }
  for (let idx = 0; idx < content.length; idx++) {
    const ch = content[idx];
    if (ch === '#' && (idx === 0 || content[idx - 1] === ' ' || content[idx - 1] === '\t')) return null;
    if (ch === ':') {
      const after = content[idx + 1];
      if (after === undefined || after === ' ' || after === '\t') {
        const rawKey = content.slice(0, idx).trim();
        if (!rawKey) throw new Error(`Empty mapping key in ${label} at line ${lineNo}`);
        assertNoForbiddenPrefix(rawKey, label, lineNo);
        return { key: rawKey, afterColonOffset: idx + 1 };
      }
    }
  }
  return null;
}

function parsePlainScalar(raw: string, label: string, lineNo: number): unknown {
  const cleaned = stripUnquotedComment(raw).trim();
  if (!cleaned || cleaned === '~' || cleaned === 'null' || cleaned === 'Null' || cleaned === 'NULL') return null;
  assertNoForbiddenPrefix(cleaned, label, lineNo);
  if (cleaned === 'true' || cleaned === 'True' || cleaned === 'TRUE') return true;
  if (cleaned === 'false' || cleaned === 'False' || cleaned === 'FALSE') return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(cleaned)) {
    const numeric = Number(cleaned);
    if (Number.isFinite(numeric)) return numeric;
  }
  return cleaned;
}

function splitFlowItems(inner: string, label: string, lineNo: number): string[] {
  if (!inner.trim()) return [];
  const items: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;
  for (let idx = 0; idx < inner.length; idx++) {
    const ch = inner[idx];
    if (inDouble) {
      if (ch === '\\') idx++;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === '\'' && inner[idx + 1] === '\'') idx++;
      else if (ch === '\'') inSingle = false;
    } else if (ch === '"') inDouble = true;
    else if (ch === '\'') inSingle = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      if (--depth < 0) throw new Error(`Unbalanced flow delimiter in ${label} at line ${lineNo}`);
    } else if (ch === ',' && depth === 0) {
      items.push(inner.slice(start, idx));
      start = idx + 1;
    }
  }
  if (inSingle || inDouble || depth !== 0) throw new Error(`Unterminated flow collection in ${label} at line ${lineNo}`);
  const tail = inner.slice(start);
  if (tail.trim().length > 0) items.push(tail);
  return items;
}

function parseFlowValue(raw: string, label: string, lineNo: number, depth: number): unknown {
  if (depth > MAX_YAML_DEPTH) throw new Error(`${label} exceeds maximum nesting depth`);
  const cleaned = stripUnquotedComment(raw).trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('"') || cleaned.startsWith('\'')) {
    const parsed = parseSingleLineQuotedToken(cleaned, 0, cleaned[0] as '"' | '\'', label, lineNo);
    if (cleaned.slice(parsed.nextIndex).trim().length > 0) {
      throw new Error(`Unexpected trailing tokens in ${label} at line ${lineNo}`);
    }
    return parsed.value;
  }
  if (cleaned.startsWith('[')) {
    if (!cleaned.endsWith(']')) throw new Error(`Unterminated flow sequence in ${label} at line ${lineNo}`);
    return splitFlowItems(cleaned.slice(1, -1), label, lineNo).map(item => parseFlowValue(item, label, lineNo, depth + 1));
  }
  if (cleaned.startsWith('{')) {
    if (!cleaned.endsWith('}')) throw new Error(`Unterminated flow mapping in ${label} at line ${lineNo}`);
    const obj: Record<string, unknown> = {};
    for (const part of splitFlowItems(cleaned.slice(1, -1), label, lineNo)) {
      const trimmedPart = part.trim();
      const entry = splitMappingEntry(trimmedPart, label, lineNo);
      if (!entry) throw new Error(`Invalid flow mapping entry in ${label} at line ${lineNo}`);
      setSafeProperty(obj, entry.key, parseFlowValue(trimmedPart.slice(entry.afterColonOffset), label, lineNo, depth + 1), label, lineNo);
    }
    return obj;
  }
  return parsePlainScalar(cleaned, label, lineNo);
}

interface BlockHeader {
  style: '|' | '>';
  chomp: 'clip' | 'strip' | 'keep';
  indentOffset?: number;
}

function parseBlockScalarHeader(rawValue: string): BlockHeader | null {
  const match = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?$/.exec(stripUnquotedComment(rawValue).trim());
  if (!match) return null;
  const chompChar = match[2] ?? match[5];
  const digitChar = match[3] ?? match[4];
  return {
    style: match[1] as '|' | '>',
    chomp: chompChar === '-' ? 'strip' : chompChar === '+' ? 'keep' : 'clip',
    ...(digitChar ? { indentOffset: Number(digitChar) } : {}),
  };
}

function foldBlockLines(lines: readonly string[], extraIndents: readonly number[]): string {
  let out = '';
  let idx = 0;
  while (idx < lines.length) {
    if (lines[idx] === '') {
      let blanks = 0;
      while (idx < lines.length && lines[idx] === '') { blanks++; idx++; }
      out += '\n'.repeat(blanks);
    } else if (extraIndents[idx] > 0) {
      if (out.length > 0 && !out.endsWith('\n')) out += '\n';
      out += lines[idx++];
      if (idx < lines.length) out += '\n';
    } else {
      if (out.length > 0 && !out.endsWith('\n')) out += ' ';
      out += lines[idx++];
    }
  }
  return out;
}

function parseBlockScalar(cursor: YamlCursor, parentIndent: number, header: BlockHeader): string {
  cursor.index++;
  const rawBlockLines: Array<{ raw: string; blank: boolean; spaces: number }> = [];
  let detectedIndent = header.indentOffset !== undefined ? parentIndent + header.indentOffset : undefined;

  while (cursor.index < cursor.lines.length) {
    const raw = cursor.lines[cursor.index];
    const lineNo = cursor.index + 1;
    if (/^ *$/.test(raw)) {
      rawBlockLines.push({ raw, blank: true, spaces: raw.length });
      cursor.index++;
      continue;
    }
    const spaces = countLeadingSpaces(raw, cursor.label, lineNo);
    if (spaces <= parentIndent) break;
    if (detectedIndent === undefined) detectedIndent = spaces;
    else if (spaces < detectedIndent) throw new Error(`Invalid block scalar indentation in ${cursor.label} at line ${lineNo}`);
    rawBlockLines.push({ raw, blank: false, spaces });
    cursor.index++;
  }

  let trailingBlanks = 0;
  while (rawBlockLines.length > 0 && rawBlockLines[rawBlockLines.length - 1].blank) {
    const popped = rawBlockLines.pop()!;
    if (detectedIndent !== undefined && popped.spaces > detectedIndent) {
      rawBlockLines.push({ ...popped, blank: false });
      break;
    }
    trailingBlanks++;
  }
  if (rawBlockLines.length === 0 || detectedIndent === undefined) {
    return header.chomp === 'keep' ? '\n'.repeat(trailingBlanks) : '';
  }

  const contentLines = rawBlockLines.map(item => (item.blank ? '' : item.raw.slice(detectedIndent)));
  const extraIndents = rawBlockLines.map(item => (item.blank ? 0 : item.spaces - detectedIndent));
  const body = header.style === '|' ? contentLines.join('\n') : foldBlockLines(contentLines, extraIndents);
  if (header.chomp === 'strip') return body;
  return header.chomp === 'keep' ? `${body}\n${'\n'.repeat(trailingBlanks)}` : `${body}\n`;
}

function parseScalarOrFlowAtCursor(cursor: YamlCursor, valueColOffset: number, depth: number): unknown {
  const rawLine = cursor.lines[cursor.index];
  const lineNo = cursor.index + 1;
  let col = valueColOffset;
  while (col < rawLine.length && (rawLine[col] === ' ' || rawLine[col] === '\t')) col++;
  const rest = rawLine.slice(col);
  if (rest.startsWith('"') || rest.startsWith('\'')) {
    return parseQuotedScalarFromCursor(cursor, col, rest[0] as '"' | '\'');
  }
  const blockHeader = parseBlockScalarHeader(rest);
  if (blockHeader) return parseBlockScalar(cursor, countLeadingSpaces(rawLine, cursor.label, lineNo), blockHeader);
  cursor.index++;
  return rest.startsWith('[') || rest.startsWith('{')
    ? parseFlowValue(rest, cursor.label, lineNo, depth)
    : parsePlainScalar(rest, cursor.label, lineNo);
}

function parseMappingEntryValue(cursor: YamlCursor, entryIndent: number, valueStartCol: number, depth: number): unknown {
  const rawLine = cursor.lines[cursor.index];
  const lineNo = cursor.index + 1;
  let col = valueStartCol;
  while (col < rawLine.length && (rawLine[col] === ' ' || rawLine[col] === '\t')) col++;
  const rest = rawLine.slice(col);
  const blockHeader = parseBlockScalarHeader(rest);
  if (blockHeader) return parseBlockScalar(cursor, entryIndent, blockHeader);
  if (rest.startsWith('"') || rest.startsWith('\'')) {
    return parseQuotedScalarFromCursor(cursor, col, rest[0] as '"' | '\'');
  }
  const stripped = stripUnquotedComment(rest).trim();
  if (stripped.length > 0) {
    cursor.index++;
    return stripped.startsWith('[') || stripped.startsWith('{')
      ? parseFlowValue(stripped, cursor.label, lineNo, depth + 1)
      : parsePlainScalar(stripped, cursor.label, lineNo);
  }
  cursor.index++;
  const next = nextMeaningfulLine(cursor);
  if (!next || next.indent < entryIndent) return null;
  if (next.indent === entryIndent) {
    return isSequenceLine(next.content) ? parseSequence(cursor, entryIndent, depth + 1) : null;
  }
  return parseNode(cursor, next.indent, depth + 1);
}

function parseMappingInto(cursor: YamlCursor, target: Record<string, unknown>, mappingIndent: number, depth: number): Record<string, unknown> {
  if (depth > MAX_YAML_DEPTH) throw new Error(`${cursor.label} exceeds maximum nesting depth`);
  while (true) {
    const next = nextMeaningfulLine(cursor);
    if (!next || next.indent < mappingIndent) break;
    if (next.indent > mappingIndent) throw new Error(`Unexpected YAML indentation in ${cursor.label} at line ${next.index + 1}`);
    if (isSequenceLine(next.content)) break;
    const lineNo = next.index + 1;
    const split = splitMappingEntry(next.content, cursor.label, lineNo);
    if (!split) throw new Error(`Expected YAML mapping entry in ${cursor.label} at line ${lineNo}`);
    const value = parseMappingEntryValue(cursor, mappingIndent, mappingIndent + split.afterColonOffset, depth);
    setSafeProperty(target, split.key, value, cursor.label, lineNo);
  }
  return target;
}

function parseSequence(cursor: YamlCursor, seqIndent: number, depth: number): unknown[] {
  if (depth > MAX_YAML_DEPTH) throw new Error(`${cursor.label} exceeds maximum nesting depth`);
  const items: unknown[] = [];
  while (true) {
    const next = nextMeaningfulLine(cursor);
    if (!next || next.indent < seqIndent) break;
    if (next.indent > seqIndent) throw new Error(`Unexpected YAML sequence indentation in ${cursor.label} at line ${next.index + 1}`);
    if (!isSequenceLine(next.content)) break;

    const lineNo = next.index + 1;
    const rawAfterDash = next.content.slice(1);
    let extraSpaces = 0;
    while (extraSpaces < rawAfterDash.length && rawAfterDash[extraSpaces] === ' ') extraSpaces++;
    if (rawAfterDash[extraSpaces] === '\t') {
      throw new Error(`Invalid tab indentation after sequence dash in ${cursor.label} at line ${lineNo}`);
    }
    const itemIndent = seqIndent + 1 + extraSpaces;
    const itemContent = rawAfterDash.slice(extraSpaces);
    if (stripUnquotedComment(itemContent).trim().length === 0) {
      cursor.index++;
      const child = nextMeaningfulLine(cursor);
      items.push(!child || child.indent <= seqIndent ? null : parseNode(cursor, child.indent, depth + 1));
      continue;
    }
    const blockHeader = parseBlockScalarHeader(itemContent);
    if (blockHeader) { items.push(parseBlockScalar(cursor, seqIndent, blockHeader)); continue; }
    const inlineMapping = splitMappingEntry(itemContent, cursor.label, lineNo);
    if (inlineMapping) {
      const itemObj: Record<string, unknown> = {};
      const firstVal = parseMappingEntryValue(cursor, itemIndent, itemIndent + inlineMapping.afterColonOffset, depth + 1);
      setSafeProperty(itemObj, inlineMapping.key, firstVal, cursor.label, lineNo);
      parseMappingInto(cursor, itemObj, itemIndent, depth + 1);
      items.push(itemObj);
      continue;
    }
    items.push(parseScalarOrFlowAtCursor(cursor, itemIndent, depth + 1));
  }
  return items;
}

function parseNode(cursor: YamlCursor, expectedIndent: number, depth: number): unknown {
  if (depth > MAX_YAML_DEPTH) throw new Error(`${cursor.label} exceeds maximum nesting depth`);
  const current = nextMeaningfulLine(cursor);
  if (!current || current.indent < expectedIndent) return null;
  if (isSequenceLine(current.content)) return parseSequence(cursor, current.indent, depth);
  if (splitMappingEntry(current.content, cursor.label, current.index + 1)) {
    return parseMappingInto(cursor, {}, current.indent, depth);
  }
  return parseScalarOrFlowAtCursor(cursor, current.indent, depth);
}

/**
 * Zero-dependency strict YAML 1.2 subset parser for gematik RefV `config.yaml`
 * and Records `AdvisorRuleSet` YAML files. Rejects tags, anchors/aliases, and
 * prototype-polluting keys, and omits input excerpts from thrown error messages.
 */
export function parseStrictYamlSubset(source: string, options: StrictYamlParseOptions = {}): unknown {
  const label = options.label ?? 'YAML configuration';
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_YAML_BYTES;
  if (Buffer.byteLength(source, 'utf8') > maxBytes) throw new Error(`${label} exceeds ${maxBytes} byte limit`);
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const trimmed = normalized.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsedJson: unknown;
    try { parsedJson = JSON.parse(trimmed) as unknown; }
    catch { throw new Error(`Invalid JSON syntax in ${label}`); }
    return sanitizeJsonValue(parsedJson, label);
  }

  const lines = normalized.split('\n');
  if (lines.length > MAX_YAML_LINES) throw new Error(`${label} exceeds maximum line count`);
  const cursor: YamlCursor = { lines, index: 0, label };
  while (cursor.index < lines.length && isIgnorableLine(lines[cursor.index])) cursor.index++;
  if (cursor.index < lines.length) {
    const firstIndent = countLeadingSpaces(lines[cursor.index], label, cursor.index + 1);
    if (firstIndent === 0 && isDocMarker(stripUnquotedComment(lines[cursor.index]), '---')) cursor.index++;
  }
  const first = nextMeaningfulLine(cursor);
  if (!first) return null;
  const result = parseNode(cursor, first.indent, 0);
  const trailing = nextMeaningfulLine(cursor);
  if (trailing) throw new Error(`Unexpected trailing YAML content in ${label} at line ${trailing.index + 1}`);
  return result;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export async function readStoredPackageManifest(packageDir: string): Promise<{ name?: string; version?: string; canonical?: string } | null> {
  try {
    const parsed = asRecord(JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf8')));
    return parsed ? {
      name: typeof parsed.name === 'string' ? parsed.name : undefined,
      version: typeof parsed.version === 'string' ? parsed.version : undefined,
      canonical: typeof parsed.canonical === 'string' ? parsed.canonical : undefined,
    } : null;
  } catch { return null; }
}

async function resolveSafePackageJsonFile(packageDir: string, filename: string): Promise<string | null> {
  if (!filename || filename.includes('\0') || filename.includes('/') || filename.includes('\\') || filename === '.' || filename === '..') return null;
  const root = path.resolve(packageDir);
  const candidate = path.resolve(root, filename);
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  try {
    const stats = await fs.lstat(candidate);
    return stats.isFile() && !stats.isSymbolicLink() && stats.size <= MAX_STRUCTURE_DEFINITION_BYTES ? candidate : null;
  } catch { return null; }
}

export interface PackageProfileSummary { url: string; version?: string; kind?: string; type?: string; packageIdentity: string }

async function readPackageProfiles(packageDir: string, identity: string): Promise<PackageProfileSummary[]> {
  let candidateFiles: string[] = [];
  try {
    const index = asRecord(JSON.parse(await fs.readFile(path.join(packageDir, '.index.json'), 'utf8')));
    if (Array.isArray(index?.files)) {
      candidateFiles = index.files.map(asRecord)
        .filter((rec): rec is Record<string, unknown> => rec?.resourceType === 'StructureDefinition' && typeof rec.filename === 'string')
        .map(rec => String(rec.filename));
    }
  } catch { /* fall back to directory scan */ }
  if (candidateFiles.length === 0) {
    const entries = await fs.readdir(packageDir).catch(() => [] as string[]);
    candidateFiles = entries.filter(name => name.endsWith('.json') && name !== 'package.json' && name !== '.index.json');
  }
  const summaries: PackageProfileSummary[] = [];
  for (const file of candidateFiles) {
    try {
      const safePath = await resolveSafePackageJsonFile(packageDir, file);
      if (!safePath) continue;
      const parsed = asRecord(JSON.parse(await fs.readFile(safePath, 'utf8')));
      if (parsed?.resourceType !== 'StructureDefinition' || typeof parsed.url !== 'string') continue;
      summaries.push({
        url: parsed.url, version: typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined,
        kind: typeof parsed.kind === 'string' ? parsed.kind : undefined, type: typeof parsed.type === 'string' ? parsed.type : undefined,
        packageIdentity: identity,
      });
    } catch { /* ignore unreadable definition files */ }
  }
  return summaries;
}

function buildSupportedProfilesFromIndex(
  dependencyLists: readonly CompiledDependencyList[],
  profilesByPkg: ReadonlyMap<string, readonly PackageProfileSummary[]>,
): CompiledValidationPack['supportedProfiles'] {
  const supported: CompiledValidationPack['supportedProfiles'] = {};
  const addEntry = (canonical: string, versionKey: string, depId: string) => {
    if (!Object.hasOwn(supported, canonical)) defineOwn(supported, canonical, { profileVersions: {} });
    const versions = supported[canonical].profileVersions;
    if (!Object.hasOwn(versions, versionKey)) defineOwn(versions, versionKey, { dependencyLists: [depId] });
    else if (!versions[versionKey].dependencyLists.includes(depId)) versions[versionKey].dependencyLists.push(depId);
  };
  for (const dep of dependencyLists) {
    const rootIdentity = dep.rootPackage ?? dep.packages[0];
    if (!rootIdentity) continue;
    for (const profile of profilesByPkg.get(rootIdentity) ?? []) {
      // Mirror gematik RefV CustomNpmPackageValidationSupport.getAllProfiles():
      // only resource profiles are exposed as top-level supportedProfiles.
      if (profile.kind !== undefined && profile.kind !== 'resource') continue;
      if (profile.type === 'Extension' || FORBIDDEN_OBJECT_KEYS.has(profile.url)) continue;
      if (profile.version && !FORBIDDEN_OBJECT_KEYS.has(profile.version)) {
        addEntry(profile.url, profile.version, dep.id);
        // Mirror ValidationModuleConfigurationSupportedProfilesBuilder.addVersionWithoutPatchnumber().
        const semverMatch = /^(\d+)\.(\d+)\.\d+$/.exec(profile.version);
        if (semverMatch) {
          addEntry(profile.url, `${semverMatch[1]}.${semverMatch[2]}`, dep.id);
        }
      }
      addEntry(profile.url, '0.0.0', dep.id);
    }
  }
  return supported;
}

function buildProfileVersionAliasesFromIndex(
  supportedProfiles: CompiledValidationPack['supportedProfiles'],
  dependencyLists: readonly CompiledDependencyList[],
  profilesByPkg: ReadonlyMap<string, readonly PackageProfileSummary[]>,
  fhirVersion: 'R4' | 'R5' | 'R6' = 'R4',
): CompiledValidationPack['profileVersionAliases'] {
  const depById = new Map(dependencyLists.map(dep => [dep.id, dep]));
  const aliases: CompiledValidationPack['profileVersionAliases'] = [];
  const seen = new Set<string>();
  for (const [canonical, entry] of Object.entries(supportedProfiles)) {
    if (canonical.startsWith('http://hl7.org/fhir/StructureDefinition/')) continue;
    for (const [requestedVersion, spec] of Object.entries(entry.profileVersions)) {
      if (!/^\d+(?:\.\d+)?$/.test(requestedVersion) || requestedVersion === '0') continue;
      for (const depId of spec.dependencyLists) {
        const dep = depById.get(depId);
        if (!dep) continue;
        for (const pkgIdentity of dep.packages) {
          const match = (profilesByPkg.get(pkgIdentity) ?? []).find(p => p.url === canonical && p.version?.startsWith(`${requestedVersion}.`));
          if (!match?.version) continue;
          const requested = `${canonical}|${requestedVersion}`;
          const key = `${pkgIdentity}|${requested}`;
          if (seen.has(key)) continue;
          seen.add(key);
          aliases.push({ requested, resolved: `${canonical}|${match.version}`, packageId: pkgIdentity, fhirVersion, reason: 'gematik-refv-supported-profile-minor-version' });
        }
      }
    }
  }
  return aliases;
}

function parseYamlBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return fallback;
}
function parseStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim()) : [];
}
function normalizeSeverity(value: unknown): 'fatal' | 'error' | 'warning' | 'information' | 'ignore' | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (lower === 'info') return 'information';
  return lower === 'fatal' || lower === 'error' || lower === 'warning' || lower === 'information' || lower === 'ignore' ? lower : null;
}
function normalizeValidityPeriodStrategy(value: unknown): 'validate' | 'ignore' | undefined {
  if (typeof value !== 'string') return undefined;
  const lower = value.trim().toLowerCase();
  return lower === 'ignore' || lower === 'validate' ? lower : undefined;
}
function parseTransforms(value: unknown): CompiledMessageTransform[] {
  if (!Array.isArray(value)) return [];
  const transforms: CompiledMessageTransform[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    const from = normalizeSeverity(rec?.severityLevelFrom);
    const to = normalizeSeverity(rec?.severityLevelTo);
    if (!rec || !from || from === 'ignore' || !to) continue;
    transforms.push({
      severityLevelFrom: from, severityLevelTo: to,
      ...(typeof rec.locatorString === 'string' && rec.locatorString ? { locatorString: rec.locatorString } : {}),
      ...(typeof rec.messageId === 'string' && rec.messageId ? { messageId: rec.messageId } : {}),
      ...(typeof rec.messageLocationRegex === 'string' && rec.messageLocationRegex ? { messageLocationRegex: rec.messageLocationRegex } : {}),
    });
  }
  return transforms;
}
function collectTransforms(section: Record<string, unknown> | undefined): CompiledMessageTransform[] {
  return section ? [...parseTransforms(section.validationMessageTransformations), ...parseTransforms(section.messageTransformations)] : [];
}
function parseFilenameToPackageIdentity(filename: string): { id: string; version: string } | null {
  const base = path.posix.basename(filename).replace(/\.tgz$/i, '');
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*?)-(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)$/.exec(base);
  return match ? { id: match[1], version: match[2] } : null;
}
function normalizePackageEntryToIdentity(entry: string, byFilename: ReadonlyMap<string, string>): string {
  const trimmed = entry.trim();
  if (byFilename.has(trimmed)) return byFilename.get(trimmed)!;
  if (trimmed.includes('#')) return trimmed;
  const parsed = parseFilenameToPackageIdentity(trimmed);
  return parsed ? `${parsed.id}#${parsed.version}` : trimmed;
}
function parseSupportedProfiles(value: unknown): CompiledValidationPack['supportedProfiles'] {
  const record = asRecord(value);
  if (!record) return {};
  const result: CompiledValidationPack['supportedProfiles'] = {};
  for (const [canonical, rawEntry] of Object.entries(record)) {
    if (FORBIDDEN_OBJECT_KEYS.has(canonical)) continue;
    const rawVersions = asRecord(asRecord(rawEntry)?.profileVersions);
    if (!rawVersions) continue;
    const profileVersions: CompiledValidationPack['supportedProfiles'][string]['profileVersions'] = {};
    for (const [version, rawSpec] of Object.entries(rawVersions)) {
      if (FORBIDDEN_OBJECT_KEYS.has(version)) continue;
      const spec = asRecord(rawSpec);
      const dependencyLists = parseStringList(spec?.dependencyLists);
      if (!spec || dependencyLists.length === 0) continue;
      const dateScope = spec.dateScope === 'resource' || spec.dateScope === 'enclosing-bundle' ? spec.dateScope : undefined;
      defineOwn(profileVersions, version, {
        dependencyLists,
        ...(typeof spec.creationDateLocator === 'string' && spec.creationDateLocator.trim() ? { creationDateLocator: spec.creationDateLocator.trim() } : {}),
        ...(dateScope ? { dateScope } : {}),
      });
    }
    if (Object.keys(profileVersions).length > 0) defineOwn(result, canonical, { profileVersions });
  }
  return result;
}
function buildDependencyListEntry(id: string, packages: string[], dep: Record<string, unknown>, rootPackage?: string): CompiledDependencyList {
  return {
    id, ...(rootPackage ? { rootPackage } : {}), packages,
    ...(typeof dep.validFrom === 'string' && dep.validFrom ? { validFrom: dep.validFrom } : {}),
    ...(typeof dep.validTill === 'string' && dep.validTill ? { validTill: dep.validTill } : {}),
    messageTransforms: collectTransforms(dep),
  };
}

function parseDependencyLists(
  validationSection: Record<string, unknown>,
  identityByFilename: ReadonlyMap<string, string>,
): CompiledDependencyList[] {
  const dependencyLists: CompiledDependencyList[] = [];
  if (Array.isArray(validationSection.dependencyLists)) {
    const usedIds = new Set<string>();
    validationSection.dependencyLists.forEach((rawDep, index) => {
      const dep = asRecord(rawDep);
      if (!dep) return;
      const rootPackage = typeof dep.fhirPackage === 'string' ? normalizePackageEntryToIdentity(dep.fhirPackage, identityByFilename) : undefined;
      const deps = parseStringList(dep.dependencies).map(item => normalizePackageEntryToIdentity(item, identityByFilename));
      const packages = [...new Set([...(rootPackage ? [rootPackage] : []), ...deps])];
      if (packages.length === 0) return;
      const baseId = rootPackage ?? `dependency-list-${index + 1}`;
      let id = baseId;
      for (let suffix = 2; usedIds.has(id); suffix++) id = `${baseId}#${suffix}`;
      usedIds.add(id);
      dependencyLists.push(buildDependencyListEntry(id, packages, dep, rootPackage));
    });
    return dependencyLists;
  }
  const depRecord = asRecord(validationSection.dependencyLists);
  if (!depRecord) return dependencyLists;
  for (const [depId, rawDep] of Object.entries(depRecord)) {
    const dep = asRecord(rawDep);
    if (!dep) continue;
    const packages = parseStringList(dep.packages).map(item => normalizePackageEntryToIdentity(item, identityByFilename));
    if (packages.length > 0) dependencyLists.push(buildDependencyListEntry(depId, packages, dep, packages[0]));
  }
  return dependencyLists;
}

function sanitizeFallbackPackId(rawFallback: string): string {
  return rawFallback.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 128) || 'gematik-pack';
}

export interface CompileGematikArchiveOptions { archivePath: string; storeRoot: string; modulePrefix?: string; materializeView?: boolean }
export interface CompileGematikEntriesOptions extends Omit<CompileGematikArchiveOptions, 'archivePath'> {
  archiveBytes: Uint8Array; entries: ReadonlyMap<string, Uint8Array>; archiveLabel?: string; fallbackId?: string;
}
export interface CompiledGematikArchiveResult { pack: CompiledValidationPack; storedPackages: StoredPackageArtifact[]; view?: MaterializedPackView }
export interface ParsedPackArchiveSpecifier { readonly archivePath: string; readonly moduleName?: string }
export interface CompileGematikJarModuleOptions { archivePath: string; moduleName: string; storeRoot: string; materializeView?: boolean }

/** Parse a CLI `--pack` archive specifier, supporting `<path>.jar#<module>` and `<path>.zip#<module>`. */
export function parsePackArchiveSpecifier(spec: string): ParsedPackArchiveSpecifier {
  const trimmed = spec.trim();
  const fragmentMatch = /\.(?:jar|zip)#(.*)$/i.exec(trimmed);
  if (!fragmentMatch) return { archivePath: trimmed };
  const rawModule = fragmentMatch[1] ?? '';
  if (!SAFE_MODULE_NAME_PATTERN.test(rawModule)) {
    throw new Error(`Invalid validation pack module name '${rawModule}' in archive specifier`);
  }
  const hashIndex = trimmed.length - rawModule.length - 1;
  return { archivePath: trimmed.slice(0, hashIndex), moduleName: rawModule };
}

function isModulePackageTgz(entryName: string, prefix: string): boolean {
  const packagePrefix = `${prefix}package/`;
  return entryName.startsWith(packagePrefix) && entryName.endsWith('.tgz') && !entryName.slice(packagePrefix.length).includes('/');
}

function selectEmbeddedModuleZip(entries: ReadonlyMap<string, Uint8Array>, moduleName: string): [string, Uint8Array] | undefined {
  const exactCandidates = [`plugins/${moduleName}.zip`, `${moduleName}.zip`, `BOOT-INF/classes/plugins/${moduleName}.zip`];
  for (const candidate of exactCandidates) {
    const found = entries.get(candidate);
    if (found) return [candidate, found];
  }
  const versioned = [...entries.entries()]
    .filter(([name]) => {
      const base = path.posix.basename(name);
      return (name === base || name === `plugins/${base}` || name === `BOOT-INF/classes/plugins/${base}`)
        && base.startsWith(`${moduleName}-`) && base.endsWith('.zip');
    })
    .sort(([left], [right]) => left.localeCompare(right));
  return versioned[0];
}

/** Compile a module inside a gematik `referencevalidator-cli-*.jar` (`erp`, `eau`, `isik5`, etc.) into a CAS-backed `CompiledValidationPack`. */
export async function compileGematikJarModuleToPack(options: CompileGematikJarModuleOptions): Promise<CompiledGematikArchiveResult> {
  const moduleName = options.moduleName.trim();
  if (!SAFE_MODULE_NAME_PATTERN.test(moduleName)) {
    throw new Error(`Invalid gematik validation module name '${options.moduleName}'`);
  }
  const archiveBytes = await fs.readFile(options.archivePath);
  const candidatePrefixes = [`${moduleName}/`, `BOOT-INF/classes/${moduleName}/`, `plugins/${moduleName}/`];
  const isCandidateZip = (name: string): boolean => {
    const base = path.posix.basename(name);
    if (name !== base && name !== `plugins/${base}` && name !== `BOOT-INF/classes/plugins/${base}`) return false;
    return base === `${moduleName}.zip` || (base.startsWith(`${moduleName}-`) && base.endsWith('.zip'));
  };
  const entries = extractZipEntries(
    archiveBytes,
    name => candidatePrefixes.some(prefix => name === `${prefix}config.yaml` || isModulePackageTgz(name, prefix)) || isCandidateZip(name),
    { maxEntries: MAX_JAR_ZIP_ENTRIES },
  );
  const matchedPrefix = candidatePrefixes.find(prefix => entries.has(`${prefix}config.yaml`));
  if (matchedPrefix) {
    return compileGematikValidationPackEntries({
      archiveBytes, entries, storeRoot: options.storeRoot, modulePrefix: matchedPrefix.slice(0, -1),
      materializeView: options.materializeView, archiveLabel: `${options.archivePath}#${moduleName}`, fallbackId: moduleName,
    });
  }
  const embeddedZip = selectEmbeddedModuleZip(entries, moduleName);
  if (embeddedZip) {
    const [zipEntryName, nestedZipBytes] = embeddedZip;
    const nestedEntries = extractZipEntries(nestedZipBytes, name => name === 'config.yaml' || isModulePackageTgz(name, ''));
    return compileGematikValidationPackEntries({
      archiveBytes: nestedZipBytes, entries: nestedEntries, storeRoot: options.storeRoot,
      materializeView: options.materializeView, archiveLabel: `${options.archivePath}#${moduleName} (${zipEntryName})`, fallbackId: moduleName,
    });
  }
  throw new Error(`Validation module '${moduleName}' not found in '${options.archivePath}'`);
}

export async function compileGematikValidationPackEntries(options: CompileGematikEntriesOptions): Promise<CompiledGematikArchiveResult> {
  const archiveLabel = options.archiveLabel ?? 'gematik validation archive';
  const sourceSha256 = sha256Buffer(options.archiveBytes);
  const prefix = options.modulePrefix ? `${options.modulePrefix.replace(/^\/+|\/+$/g, '')}/` : '';
  const configEntryName = `${prefix}config.yaml`;
  const packageDirPrefix = `${prefix}package/`;

  const configBytes = options.entries.get(configEntryName);
  if (!configBytes) throw new Error(`Missing '${configEntryName}' in '${archiveLabel}'`);
  if (configBytes.byteLength > MAX_CONFIG_YAML_BYTES) throw new Error(`'${configEntryName}' exceeds the maximum allowed size (${MAX_CONFIG_YAML_BYTES} bytes)`);

  const rawConfig = asRecord(parseStrictYamlSubset(Buffer.from(configBytes).toString('utf8'), { label: configEntryName, maxBytes: MAX_CONFIG_YAML_BYTES }));
  if (!rawConfig) throw new Error(`Invalid YAML mapping in '${configEntryName}'`);

  const specVersion = typeof rawConfig.configSpecVersion === 'string' || typeof rawConfig.configSpecVersion === 'number' ? String(rawConfig.configSpecVersion) : '';
  const isV3 = specVersion.startsWith('3.') || asRecord(rawConfig.validationOptions)?.messageTransformations !== undefined;
  const isV2 = !isV3 && (specVersion.startsWith('2.') || asRecord(rawConfig.validation) !== null);
  const validationSection = (isV2 || isV3) ? (asRecord(rawConfig.validation) ?? rawConfig) : rawConfig;
  const validationOptions = asRecord(validationSection.validationOptions) ?? asRecord(rawConfig.validationOptions);

  const tgzEntries = [...options.entries.entries()]
    .filter(([name]) => name.startsWith(packageDirPrefix) && name.endsWith('.tgz') && !name.slice(packageDirPrefix.length).includes('/'))
    .sort(([left], [right]) => left.localeCompare(right));
  if (tgzEntries.length === 0) throw new Error(`Gematik validation archive '${archiveLabel}' does not contain any '${packageDirPrefix}*.tgz' artifacts`);

  const storedPackages: StoredPackageArtifact[] = [];
  const packageRefs: CompiledPackageRef[] = [];
  const profilesByPkg = new Map<string, PackageProfileSummary[]>();
  const canonicalByPkg = new Map<string, string>();
  const identityByFilename = new Map<string, string>();

  for (const [entryName, tgzBytes] of tgzEntries) {
    const filename = path.posix.basename(entryName);
    const parsedFromName = parseFilenameToPackageIdentity(filename);
    const stored = await storePackageArchive({
      storeRoot: options.storeRoot, id: parsedFromName?.id ?? filename.replace(/\.tgz$/i, ''),
      version: parsedFromName?.version ?? '0.0.0', tgzBytes,
    });
    const manifest = await readStoredPackageManifest(stored.packageDir);
    const id = manifest?.name ?? stored.id;
    const version = manifest?.version ?? stored.version;
    const identity = `${id}#${version}`;
    storedPackages.push({ ...stored, id, version });
    if (manifest?.canonical) canonicalByPkg.set(identity, manifest.canonical);
    profilesByPkg.set(identity, await readPackageProfiles(stored.packageDir, identity));
    identityByFilename.set(filename, identity);
    packageRefs.push({ id, version, sha256: stored.sha256, filename, source: 'embedded-tgz' });
  }

  const dependencyLists = parseDependencyLists(validationSection, identityByFilename);
  const parsedSupported = parseSupportedProfiles(validationSection.supportedProfiles ?? rawConfig.supportedProfiles);
  const supportedProfiles = Object.keys(parsedSupported).length > 0 ? parsedSupported : buildSupportedProfilesFromIndex(dependencyLists, profilesByPkg);
  const profileVersionAliases = buildProfileVersionAliasesFromIndex(supportedProfiles, dependencyLists, profilesByPkg, 'R4');

  const prefixes = new Set<string>();
  const canonicals = new Set<string>(Object.keys(supportedProfiles));
  for (const dep of dependencyLists) {
    const rootIdentity = dep.rootPackage ?? dep.packages[0];
    if (!rootIdentity) continue;
    const pkgCanonical = canonicalByPkg.get(rootIdentity);
    if (pkgCanonical) prefixes.add(pkgCanonical.endsWith('/') ? pkgCanonical : `${pkgCanonical}/`);
    for (const profile of profilesByPkg.get(rootIdentity) ?? []) canonicals.add(profile.url);
  }
  const selector: CompiledValidationPack['selector'] = {
    ...(prefixes.size > 0 ? { profilePrefixes: [...prefixes].sort() } : {}),
    ...(canonicals.size > 0 ? { profileCanonicals: [...canonicals].sort() } : {}),
  };

  const validityStrategy = normalizeValidityPeriodStrategy(validationOptions?.profileValidityPeriodCheckStrategy ?? validationSection.profileValidityPeriodCheckStrategy);
  const acceptedEncodings = parseStringList(validationSection.acceptedEncodings).map(enc => enc.toLowerCase()).filter((enc): enc is 'xml' | 'json' => enc === 'xml' || enc === 'json');
  const ucumSeverity = normalizeSeverity(validationSection.ucumValidationSeverityLevel);
  const rawId = typeof rawConfig.id === 'string' && rawConfig.id.trim() ? rawConfig.id.trim() : sanitizeFallbackPackId(options.fallbackId ?? 'gematik-pack');
  const rawVersion = typeof rawConfig.version === 'string' || typeof rawConfig.version === 'number' ? String(rawConfig.version).trim() || '0.0.0' : '0.0.0';

  const pack = parseCompiledValidationPack({
    schemaVersion: '1.0', id: rawId, version: rawVersion,
    sourceFormat: isV3 ? 'gematik-refv-v3' : isV2 ? 'gematik-refv-v2' : 'gematik-refv-v1', sourceSha256,
    ...(typeof rawConfig.author === 'string' ? { author: rawConfig.author } : {}),
    ...(typeof rawConfig.description === 'string' ? { description: rawConfig.description } : {}),
    ...(typeof rawConfig.specUrl === 'string' ? { specUrl: rawConfig.specUrl } : {}),
    fhirVersion: 'R4', timeZone: 'Europe/Berlin', packageRefs, dependencyLists, supportedProfiles, selector,
    policy: {
      unknownProfilePolicy: parseYamlBoolean(validationSection.errorOnUnknownProfile, false) ? 'unsupported' : 'allow-base-fallback',
      unknownExtensionPolicy: parseYamlBoolean(validationSection.anyExtensionsAllowed, true) ? 'allow' : 'error',
      supportedProfileVersionMatch: 'exact',
      ...(validityStrategy ? { profileValidityPeriodCheckStrategy: validityStrategy } : {}),
      requireDeclaredProfile: true, allowExampleUrls: true,
      ignoredCodeSystems: parseStringList(validationSection.ignoredCodeSystems),
      ignoredValueSets: parseStringList(validationSection.ignoredValueSets),
      ...(acceptedEncodings.length > 0 ? { acceptedEncodings } : {}),
      ...(ucumSeverity && ucumSeverity !== 'ignore' && ucumSeverity !== 'fatal' ? { ucumValidationSeverityLevel: ucumSeverity } : {}),
      messageTransforms: [...collectTransforms(validationSection), ...collectTransforms(validationOptions ?? undefined)],
    },
    profileVersionAliases, profileDependencyAliases: [],
  });

  const view = options.materializeView !== false
    ? await materializePackPackageView({
      storeRoot: options.storeRoot, packId: pack.id, fhirVersion: pack.fhirVersion,
      packages: packageRefs.map(({ id, version, sha256 }) => ({ id, version, sha256 })),
    })
    : undefined;

  return { pack, storedPackages, view };
}

/** Compile a gematik Reference Validator `.zip` (v2/v3) or `referencevalidator-cli-*.jar` module (v1) into a CAS-backed `CompiledValidationPack`. */
export async function compileGematikArchiveToPack(options: CompileGematikArchiveOptions): Promise<CompiledGematikArchiveResult> {
  if (options.modulePrefix && options.archivePath.toLowerCase().endsWith('.jar')) {
    return compileGematikJarModuleToPack({
      archivePath: options.archivePath, moduleName: options.modulePrefix.replace(/^\/+|\/+$/g, ''),
      storeRoot: options.storeRoot, materializeView: options.materializeView,
    });
  }
  const archiveBytes = await fs.readFile(options.archivePath);
  const prefix = options.modulePrefix ? `${options.modulePrefix.replace(/^\/+|\/+$/g, '')}/` : '';
  const entries = extractZipEntries(
    archiveBytes,
    name => name === `${prefix}config.yaml` || isModulePackageTgz(name, prefix),
    options.archivePath.toLowerCase().endsWith('.jar') ? { maxEntries: MAX_JAR_ZIP_ENTRIES } : undefined,
  );
  return compileGematikValidationPackEntries({
    ...options, archiveBytes, entries, archiveLabel: options.archivePath,
    fallbackId: path.basename(options.archivePath, path.extname(options.archivePath)),
  });
}
