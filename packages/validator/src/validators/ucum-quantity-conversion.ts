import { createRequire } from 'node:module';
import { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import { logger } from '../logger.js';
import { validationFailureMetadata } from '../utils/sensitive-logging-metadata.js';

// `ucum-lhc` ships only a CJS entry point; under ESM `require` is undefined.
const cjsRequire = createRequire(import.meta.url);

interface UcumLhcConversionUtils {
  convertUnitTo(fromCode: string, value: number, toCode: string): unknown;
}

/** Affine for linear scales (`[degF]` → `Cel`); `nonlinear` falls back to direct UCUM conversion (`B[SPL]`, `dB`, `Np`). */
type UnitConversion = { kind: 'affine'; scale: number; offset: number } | { kind: 'nonlinear' };

const conversions = new BoundedLruCache<string, UnitConversion | null>(256);
let conversionUtils: UcumLhcConversionUtils | null | undefined;

/**
 * Express `value`, given in `fromCode`, in `toCode`. Returns null when the two
 * units are not commensurable or when ucum-lhc is unavailable: the caller then
 * has no basis for an ordering and must not report one.
 */
export function convertUcumValue(value: number, fromCode: string, toCode: string): number | null {
    if (fromCode === toCode) return value;
    const conversion = resolveConversion(fromCode, toCode);
    if (!conversion) return null;
    return conversion.kind === 'nonlinear'
        ? convertOnce(fromCode, value, toCode)
        : conversion.scale * value + conversion.offset;
}

/** Test seam: the lazy singleton and its cache must not leak between cases. */
export function resetUcumConversionCache(): void {
    conversions.clear();
    conversionUtils = undefined;
}

function resolveConversion(fromCode: string, toCode: string): UnitConversion | null {
    const key = `${fromCode}|${toCode}`;
    const cached = conversions.get(key);
    if (cached !== undefined) return cached;

    const offset = convertOnce(fromCode, 0, toCode);
    const atOne = convertOnce(fromCode, 1, toCode);
    const atTwo = convertOnce(fromCode, 2, toCode);
    let conversion: UnitConversion | null = null;
    if (offset !== null && atOne !== null && atTwo !== null) {
        const scale = atOne - offset;
        const secondDelta = atTwo - atOne;
        const isAffine = scale > 0 && Math.abs(secondDelta - scale) <= 1e-9 * Math.max(1, Math.abs(scale));
        if (isAffine) {
            conversion = { kind: 'affine', scale, offset };
        } else if (scale > 0 && secondDelta > 0) {
            // Monotonically increasing special/non-linear UCUM unit (e.g. B[SPL], dB, Np).
            conversion = { kind: 'nonlinear' };
        }
    } else if (atOne !== null && atTwo !== null && atTwo > atOne) {
        // Domain-restricted monotonic special unit (e.g. Pa → B[SPL] where 0 is outside log domain).
        conversion = { kind: 'nonlinear' };
    }
    conversions.set(key, conversion);
    return conversion;
}

function convertOnce(fromCode: string, value: number, toCode: string): number | null {
    const utils = getConversionUtils();
    if (!utils) return null;
    try {
        const result = asRecord(utils.convertUnitTo(fromCode, value, toCode));
        if (result?.status !== 'succeeded') return null;
        const converted = result.toVal;
        return typeof converted === 'number' && Number.isFinite(converted) ? converted : null;
    } catch (error) {
        logger.debug('[UcumConversion] convertUnitTo threw', validationFailureMetadata(error));
        return null;
    }
}

function getConversionUtils(): UcumLhcConversionUtils | null {
    if (conversionUtils !== undefined) return conversionUtils;
    try {
        const factory = asPropertyBag(asPropertyBag(cjsRequire('@lhncbc/ucum-lhc'))?.UcumLhcUtils);
        if (typeof factory?.getInstance !== 'function') {
            throw new TypeError('UCUM module does not expose UcumLhcUtils.getInstance');
        }
        const instance: unknown = factory.getInstance.call(factory);
        conversionUtils = typeof asRecord(instance)?.convertUnitTo === 'function'
            ? instance as UcumLhcConversionUtils
            : null;
    } catch (error) {
        logger.debug('[UcumConversion] ucum-lhc is unavailable', validationFailureMetadata(error));
        conversionUtils = null;
    }
    return conversionUtils;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

// `UcumLhcUtils` is a class, so the factory lookup has to accept a function.
function asPropertyBag(value: unknown): Record<string, unknown> | undefined {
    return (typeof value === 'object' && value !== null) || typeof value === 'function'
        ? value as Record<string, unknown>
        : undefined;
}
