import { zipSync } from 'fflate';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ValidationCodes } from '../../issues/codes/index.js';
import { extractZipEntries, isSafeZipEntryName } from '../minimal-zip-reader.js';
import { HAPI_MESSAGE_ID_TO_RECORDS_CODES, resolveHapiMessageIdCodes } from '../validation-pack-routing.js';

describe("hapi-message-id-map-coverage", () => {
  const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

  /** HAPI messages describing behaviour Records deliberately does not reproduce. */
  const NO_RECORDS_EQUIVALENT = new Set([
    // Records validates every declared profile of a contained resource instead of refusing.
    'BUNDLE_BUNDLE_ENTRY_MULTIPLE_PROFILES',
    'Terminology_TX_Coding_Count',
  ]);

  /** messageIds referenced by the pinned gematik RefV 2.16.6 config.yaml transformations. */
  const REFV_REFERENCED_MESSAGE_IDS = [
    'Reference_REF_CantMatchChoice',
    'Terminology_PassThrough_TX_Message',
    'Terminology_TX_Confirm_4a',
    'Terminology_TX_NoValid_12',
    'Validation_VAL_Profile_Minimum',
    'Validation_VAL_Profile_Minimum_SLICE',
    'Validation_VAL_Profile_NotSlice',
    '_DT_Fixed_Wrong',
  ];

  function collectEmittedCodes(dir: string, out: Set<string>): Set<string> {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__') collectEmittedCodes(full, out);
        continue;
      }
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
      for (const match of readFileSync(full, 'utf8').matchAll(/code: ['"]([a-z][a-z0-9-]+)['"]/g)) {
        out.add(match[1]!);
      }
    }
    return out;
  }

  const knownCodes = collectEmittedCodes(SRC_ROOT, new Set(Object.keys(ValidationCodes)));

  function matchesKnownCode(mapped: string): boolean {
    // Pack transforms compare `issue.code === code || issue.code.startsWith(code)`.
    return [...knownCodes].some(code => code === mapped || code.startsWith(mapped));
  }

  describe('HAPI messageId → Records code map', () => {
    it.each(Object.entries(HAPI_MESSAGE_ID_TO_RECORDS_CODES).filter(([id]) => !NO_RECORDS_EQUIVALENT.has(id)))(
      '%s names at least one code the validator emits',
      (_messageId, codes) => {
        expect(codes.filter(matchesKnownCode)).not.toEqual([]);
      },
    );

    it.each(REFV_REFERENCED_MESSAGE_IDS)('maps RefV-referenced %s to emitted codes', messageId => {
      const resolved = resolveHapiMessageIdCodes(messageId);
      expect(resolved.length).toBeGreaterThan(1);
      expect(resolved.slice(1).some(matchesKnownCode)).toBe(true);
    });

    it('maps required-binding failures to the binding codes Records produces', () => {
      for (const messageId of ['Terminology_TX_Confirm_4a', 'Terminology_TX_NoValid_12', 'Terminology_TX_NoValid_1_CC']) {
        expect(resolveHapiMessageIdCodes(messageId)).toContain('terminology-binding-required');
      }
      expect(resolveHapiMessageIdCodes('Validation_VAL_Profile_Minimum_SLICE')).toContain('profile-slice-min-cardinality');
      expect(resolveHapiMessageIdCodes('_DT_Fixed_Wrong')).toContain('profile-fixed-value-mismatch');
    });
  });
});

describe("minimal-zip-reader", () => {
  interface RawZipSpec {
    name: string;
    method?: number;
    flags?: number;
    rawData?: Buffer;
    declaredCompressedSize?: number;
    declaredUncompressedSize?: number;
    declaredCrc32?: number;
    localHeaderOffsetOverride?: number;
  }

  function buildCraftedZip(specs: RawZipSpec[], options?: {
    diskNumber?: number;
    centralDisk?: number;
    entriesOnDisk?: number;
    entryCountOverride?: number;
    centralSizeOverride?: number;
    centralOffsetOverride?: number;
    comment?: Buffer;
  }): Buffer {
    const localChunks: Buffer[] = [];
    const localOffsets: number[] = [];
    let offset = 0;

    for (const spec of specs) {
      localOffsets.push(offset);
      const nameBuf = Buffer.from(spec.name, 'utf8');
      const data = spec.rawData ?? Buffer.alloc(0);
      const header = Buffer.alloc(30 + nameBuf.length);
      header.writeUInt32LE(0x04034b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(spec.flags ?? 0, 6);
      header.writeUInt16LE(spec.method ?? 0, 8);
      header.writeUInt32LE((spec.declaredCrc32 ?? crc32(data)) >>> 0, 14);
      header.writeUInt32LE(spec.declaredCompressedSize ?? data.length, 18);
      header.writeUInt32LE(spec.declaredUncompressedSize ?? data.length, 22);
      header.writeUInt16LE(nameBuf.length, 26);
      header.writeUInt16LE(0, 28);
      nameBuf.copy(header, 30);
      localChunks.push(header, data);
      offset += header.length + data.length;
    }

    const centralOffset = offset;
    const centralChunks: Buffer[] = [];
    for (let idx = 0; idx < specs.length; idx++) {
      const spec = specs[idx]!;
      const nameBuf = Buffer.from(spec.name, 'utf8');
      const data = spec.rawData ?? Buffer.alloc(0);
      const entry = Buffer.alloc(46 + nameBuf.length);
      entry.writeUInt32LE(0x02014b50, 0);
      entry.writeUInt16LE(20, 4);
      entry.writeUInt16LE(20, 6);
      entry.writeUInt16LE(spec.flags ?? 0, 8);
      entry.writeUInt16LE(spec.method ?? 0, 10);
      entry.writeUInt32LE((spec.declaredCrc32 ?? crc32(data)) >>> 0, 16);
      entry.writeUInt32LE(spec.declaredCompressedSize ?? data.length, 20);
      entry.writeUInt32LE(spec.declaredUncompressedSize ?? data.length, 24);
      entry.writeUInt16LE(nameBuf.length, 28);
      entry.writeUInt16LE(0, 30);
      entry.writeUInt16LE(0, 32);
      entry.writeUInt32LE(spec.localHeaderOffsetOverride ?? localOffsets[idx]!, 42);
      nameBuf.copy(entry, 46);
      centralChunks.push(entry);
    }

    const centralBuf = Buffer.concat(centralChunks);
    const comment = options?.comment ?? Buffer.alloc(0);
    const eocd = Buffer.alloc(22 + comment.length);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(options?.diskNumber ?? 0, 4);
    eocd.writeUInt16LE(options?.centralDisk ?? 0, 6);
    eocd.writeUInt16LE(options?.entriesOnDisk ?? specs.length, 8);
    eocd.writeUInt16LE(options?.entryCountOverride ?? specs.length, 10);
    eocd.writeUInt32LE(options?.centralSizeOverride ?? centralBuf.length, 12);
    eocd.writeUInt32LE(options?.centralOffsetOverride ?? centralOffset, 16);
    eocd.writeUInt16LE(comment.length, 20);
    comment.copy(eocd, 22);

    return Buffer.concat([...localChunks, centralBuf, eocd]);
  }

  describe('minimal-zip-reader security hardening', () => {
    it('validates safe entry paths and rejects traversal, drive letters, backslashes, and control chars', () => {
      expect(isSafeZipEntryName('pack.json')).toBe(true);
      expect(isSafeZipEntryName('package/de.gematik.test-1.0.0.tgz')).toBe(true);
      for (const unsafe of [
        '',
        '/etc/passwd',
        '../evil.json',
        'package/../../evil.tgz',
        'package\\evil.tgz',
        'C:/Windows/win.ini',
        'd:evil.json',
        'pack\u0000.json',
        'pack\r\n.json',
        'pack\u007f.json',
        'a'.repeat(1025),
      ]) {
        expect(isSafeZipEntryName(unsafe), unsafe).toBe(false);
      }
    });

    it('rejects ZIP-slip entries even when filtered out or marked as directories, and escapes control chars in errors', () => {
      const withFilteredTraversal = zipSync({
        'pack.json': new TextEncoder().encode('{"ok":true}'),
        '../../etc/passwd': new TextEncoder().encode('root:x:0:0'),
      });
      expect(() => extractZipEntries(withFilteredTraversal, name => name === 'pack.json'))
        .toThrow(/Unsafe ZIP entry path/);

      const dirTraversal = buildCraftedZip([{ name: '../escaped-dir/' }]);
      expect(() => extractZipEntries(dirTraversal)).toThrow(/Unsafe ZIP entry path/);

      const controlName = buildCraftedZip([{ name: 'bad\u0000\u001b[31mname.json' }]);
      expect(() => extractZipEntries(controlName)).toThrow(/\\u0000\\u001b\[31m/);
    });

    it('rejects duplicate entry names and overlapping non-recursive zip-bomb entry ranges', () => {
      const payload = Buffer.from('hello');
      const duplicate = buildCraftedZip([
        { name: 'pack.json', rawData: payload },
        { name: 'pack.json', rawData: payload },
      ]);
      expect(() => extractZipEntries(duplicate)).toThrow(/duplicate entry/);

      const deflated = deflateRawSync(Buffer.alloc(1024, 0x41));
      const sharedBomb = buildCraftedZip([
        {
          name: 'a.json',
          method: 8,
          rawData: deflated,
          declaredCompressedSize: deflated.length,
          declaredUncompressedSize: 1024,
          declaredCrc32: crc32(Buffer.alloc(1024, 0x41)),
        },
        {
          name: 'b.json',
          method: 8,
          rawData: Buffer.alloc(0),
          declaredCompressedSize: deflated.length,
          declaredUncompressedSize: 1024,
          declaredCrc32: crc32(Buffer.alloc(1024, 0x41)),
          localHeaderOffsetOverride: 0,
        },
      ]);
      expect(() => extractZipEntries(sharedBomb)).toThrow(/overlapping entry data/);
    });

    it('enforces entry-count and uncompressed byte caps against declared and spoofed deflate streams', () => {
      const twoEntries = zipSync({
        'a.txt': new TextEncoder().encode('12345'),
        'b.txt': new TextEncoder().encode('67890'),
      });
      expect(() => extractZipEntries(twoEntries, undefined, { maxEntries: 1 }))
        .toThrow(/exceeds maximum entry count/);
      expect(() => extractZipEntries(twoEntries, undefined, { maxTotalUncompressedBytes: 8 }))
        .toThrow(/exceeds maximum uncompressed size limit/);

      // Header lies (claims 4 bytes), actual deflate stream expands to 4096 bytes.
      const bigPlain = Buffer.alloc(4096, 0x42);
      const spoofedBomb = buildCraftedZip([{
        name: 'bomb.bin',
        method: 8,
        rawData: deflateRawSync(bigPlain),
        declaredUncompressedSize: 4,
        declaredCrc32: crc32(bigPlain),
      }]);
      expect(() => extractZipEntries(spoofedBomb, undefined, { maxTotalUncompressedBytes: 256 }))
        .toThrow(/exceeds maximum uncompressed size limit/);
      expect(() => extractZipEntries(spoofedBomb, undefined, { maxTotalUncompressedBytes: 16_384 }))
        .toThrow(/uncompressed size mismatch/);
    });

    it('rejects truncated/corrupt EOCD, central directory bounds, CRC mismatches, encrypted, multi-disk, and ZIP64 records', () => {
      expect(() => extractZipEntries(Buffer.alloc(10))).toThrow(/too small/);
      expect(() => extractZipEntries(Buffer.alloc(64, 0xff))).toThrow(/end of central directory record not found/);

      const badCentralBounds = buildCraftedZip([{ name: 'a.txt', rawData: Buffer.from('ok') }], {
        centralSizeOverride: 9999,
      });
      expect(() => extractZipEntries(badCentralBounds)).toThrow(/central directory out of bounds/);

      const truncatedCentralEntry = buildCraftedZip([{ name: 'long-entry-name.txt', rawData: Buffer.from('ok') }], {
        centralSizeOverride: 48,
      });
      expect(() => extractZipEntries(truncatedCentralEntry)).toThrow(/central directory entry out of bounds/);

      const localPointsIntoCentral = buildCraftedZip([{
        name: 'a.txt',
        rawData: Buffer.from('ok'),
        localHeaderOffsetOverride: 9999,
      }]);
      expect(() => extractZipEntries(localPointsIntoCentral)).toThrow(/malformed local header/);

      const dataOverrunsCentral = buildCraftedZip([{
        name: 'a.txt',
        rawData: Buffer.from('ok'),
        declaredCompressedSize: 500,
        declaredUncompressedSize: 500,
      }]);
      expect(() => extractZipEntries(dataOverrunsCentral)).toThrow(/compressed data out of bounds/);

      const badCrc = buildCraftedZip([{
        name: 'a.txt',
        rawData: Buffer.from('hello'),
        declaredCrc32: 0x12345678,
      }]);
      expect(() => extractZipEntries(badCrc)).toThrow(/CRC-32 mismatch/);

      const encrypted = buildCraftedZip([{ name: 'a.txt', flags: 0x0001, rawData: Buffer.from('secret') }]);
      expect(() => extractZipEntries(encrypted)).toThrow(/encrypted entry/);

      const multiDisk = buildCraftedZip([{ name: 'a.txt', rawData: Buffer.from('ok') }], { diskNumber: 1 });
      expect(() => extractZipEntries(multiDisk)).toThrow(/multi-disk/);

      const zip64 = buildCraftedZip([], { entryCountOverride: 0xffff });
      expect(() => extractZipEntries(zip64)).toThrow(/ZIP64/);
    });

    it('extracts valid stored and deflate archives including trailing ZIP comments containing EOCD magic bytes', () => {
      const fakeEocdInComment = Buffer.alloc(30);
      fakeEocdInComment.writeUInt32LE(0x06054b50, 4);
      const plain = Buffer.from('{"schemaVersion":"1.0"}', 'utf8');
      const deflated = deflateRawSync(plain);
      const archive = buildCraftedZip([
        { name: 'stored.json', method: 0, rawData: plain },
        {
          name: 'deflated.json',
          method: 8,
          rawData: deflated,
          declaredCompressedSize: deflated.length,
          declaredUncompressedSize: plain.length,
          declaredCrc32: crc32(plain),
        },
      ], { comment: fakeEocdInComment });

      const extracted = extractZipEntries(archive);
      expect(Buffer.from(extracted.get('stored.json')!).toString('utf8')).toBe('{"schemaVersion":"1.0"}');
      expect(Buffer.from(extracted.get('deflated.json')!).toString('utf8')).toBe('{"schemaVersion":"1.0"}');
    });
  });
});
