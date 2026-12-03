import fhirpath from 'fhirpath';
import { numberSource } from '../input/number-source.js';
import { copyFhirPrimitiveContext } from '../core/fhir-primitive-sidecar.js';
import { createSchemaCursor, resolveChild, type SchemaCursor } from '../input/fhir-xml-schema-cursor.js';
import type { ProfileConformanceLookup } from './sd-fhirpath-profile-conformance.js';

export class DecimalSourceUnavailableError extends Error {
  constructor() {
    super('Original decimal representation is unavailable for this FHIRPath conversion');
    this.name = 'DecimalSourceUnavailableError';
  }
}

function unavailableDecimal(value: number) {
  const decimal = fhirpath.FP_Decimal.getDecimal(value);
  unavailableSources.add(decimal);
  return decimal;
}

const unavailableSources = new WeakSet<object>();
const CYCLE_DETECTED = Symbol('CycleDetected');

export function assertDecimalSourceAvailable(values: readonly unknown[]): void {
  const unknownSource = (value: unknown, depth = 0): boolean => {
    if (!value || typeof value !== 'object' || depth > 3) return false;
    if (unavailableSources.has(value)) return true;
    return unknownSource(Reflect.get(value, 'data'), depth + 1) || unknownSource(Reflect.get(value, 'value'), depth + 1);
  };
  if (values.some(value => unknownSource(value))) throw new DecimalSourceUnavailableError();
}

function assignPlainProperty(target: Record<string, unknown>, property: string, value: unknown): void {
  if (property in Object.prototype) {
    Object.defineProperty(target, property, { value, enumerable: true, configurable: true, writable: true });
  } else {
    target[property] = value;
  }
}

/** A validation-local evaluation graph; the caller's FHIR numbers stay numbers. */
export class FhirPathDecimalInput {
  private copies = new WeakMap<object, unknown>();
  private originals = new WeakMap<object, object>();
  private readonly visiting = new Set<object>();

  constructor(private readonly version: 'R4' | 'R5' | 'R6', private readonly rootType?: string) {}

  project<T>(value: T): T {
    const cursor = this.rootType ? createSchemaCursor(this.rootType, this.version) : undefined;
    try {
      return this.visit(value, false, cursor) as T;
    } catch (error: unknown) {
      if (error !== CYCLE_DETECTED) throw error;
      this.copies = new WeakMap<object, unknown>();
      this.originals = new WeakMap<object, object>();
      this.visiting.clear();
      return this.visit(value, true, cursor) as T;
    }
  }

  conformance(lookup?: ProfileConformanceLookup): ProfileConformanceLookup | undefined {
    return lookup ? (node, url) => lookup(this.originals.get(node) ?? node, url) : undefined;
  }

  private visit(
    value: unknown, eager: boolean, cursor?: SchemaCursor, owner?: object, key?: string, type?: string, depth = 0,
  ): unknown {
    if (typeof value === 'number') {
      const lexical = owner && key !== undefined ? numberSource(owner, key, value) : undefined;
      if (lexical !== undefined) return fhirpath.FP_Decimal.getDecimal(lexical);
      return type === 'decimal' && Number.isFinite(value) ? unavailableDecimal(value) : value;
    }
    if (!value || typeof value !== 'object') return value;
    const existing = this.copies.get(value);
    if (existing !== undefined) return existing;
    if (depth > 200) throw new Error('FHIRPath decimal input exceeded depth limit');

    if (!Array.isArray(value)) {
      // Typed FHIRPath nodes and other library objects already have their own
      // semantics. Rebuilding them as plain objects destroys those semantics.
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return value;
    }

    if (!eager) {
      if (this.visiting.has(value)) throw CYCLE_DETECTED;
      this.visiting.add(value);
    }
    try {
      return Array.isArray(value)
        ? this.visitArray(value, eager, cursor, type, depth)
        : this.visitObject(value as Record<string, unknown>, eager, cursor, depth);
    } finally {
      if (!eager) this.visiting.delete(value);
    }
  }

  private visitArray(value: unknown[], eager: boolean, cursor: SchemaCursor | undefined, type: string | undefined, depth: number): unknown[] {
    let output: unknown[] | undefined = eager ? [] : undefined;
    if (output) {
      this.copies.set(value, output);
      this.originals.set(output, value);
      copyFhirPrimitiveContext(value, output);
    }
    for (let index = 0; index < value.length; index++) {
      const item = value[index];
      const projected = (typeof item === 'number' || (item !== null && typeof item === 'object'))
        ? this.visit(item, eager, cursor, value, String(index), type, depth + 1)
        : item;
      if (!output && projected !== item) {
        output = value.slice(0, index);
        this.copies.set(value, output);
        this.originals.set(output, value);
        copyFhirPrimitiveContext(value, output);
      }
      if (output) output.push(projected);
    }
    if (!output) {
      this.copies.set(value, value);
      return value;
    }
    return output;
  }

  private visitObject(
    record: Record<string, unknown>, eager: boolean, cursor: SchemaCursor | undefined, depth: number,
  ): Record<string, unknown> {
    if (typeof record.resourceType === 'string') cursor = createSchemaCursor(record.resourceType, this.version);
    const keys = Object.keys(record);
    let output: Record<string, unknown> | undefined = eager ? {} : undefined;
    if (output) {
      this.copies.set(record, output);
      this.originals.set(output, record);
      copyFhirPrimitiveContext(record, output);
    }
    const initLazy = (upto: number): Record<string, unknown> => {
      const created: Record<string, unknown> = {};
      for (let prev = 0; prev < upto; prev++) assignPlainProperty(created, keys[prev], record[keys[prev]]);
      this.copies.set(record, created);
      this.originals.set(created, record);
      copyFhirPrimitiveContext(record, created);
      return created;
    };
    for (let index = 0; index < keys.length; index++) {
      const property = keys[index];
      if (property === '__path__') {
        output ??= initLazy(index);
        continue;
      }
      const child = record[property];
      let projected = child;
      if (typeof child === 'number' || (child !== null && typeof child === 'object')) {
        const resolved = resolveChild(cursor, property);
        projected = this.visit(child, eager, resolved?.next, record, property, resolved?.type, depth + 1);
      }
      if (!output && projected !== child) output = initLazy(index);
      if (output) assignPlainProperty(output, property, projected);
    }
    if (!output) {
      this.copies.set(record, record);
      return record;
    }
    return output;
  }
}
