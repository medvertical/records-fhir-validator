import { readFileSync } from 'node:fs';
import { SaxesParser } from 'saxes';
import { describe, expect, it, vi } from 'vitest';
import { getDefaultUcumCodeValidator, UcumCodeValidator } from '../ucum-validator.js';
import { validateCodingHygiene } from '../../core/executors/terminology-coding-hygiene-rules.js';

function officialDefinitions() {
  const units: Array<{ code: string; metric: boolean }> = [];
  const prefixes: string[] = [];
  const parser = new SaxesParser();
  parser.on('opentag', node => {
    if (node.name === 'unit' || node.name === 'base-unit') {
      units.push({ code: String(node.attributes.Code),
        metric: node.name === 'base-unit' || node.attributes.isMetric === 'yes' });
    }
    if (node.name === 'prefix') prefixes.push(String(node.attributes.Code));
  });
  parser.write(readFileSync(new URL('../../../vendor/source/ucum-2.2-essence.xml', import.meta.url), 'utf8')).close();
  return { units, prefixes };
}

describe('pinned UCUM 2.2 syntax authority', () => {
  it('accepts every official atom and every prefix on a metric base unit', () => {
    const { units, prefixes } = officialDefinitions();
    expect(units).toHaveLength(312);
    expect(prefixes).toHaveLength(24);
    const validator = new UcumCodeValidator();
    for (const { code } of units) expect(validator.validate(code, '2.2'), code).toEqual({ valid: true });
    for (const prefix of prefixes) for (const { code } of units.filter(unit => unit.metric)) {
      expect(validator.validate(`${prefix}${code}`, '2.2'), `${prefix}${code}`).toEqual({ valid: true });
    }
  });

  it('does not prefix any nonmetric bracketed atom', () => {
    const { units, prefixes } = officialDefinitions();
    const nonmetric = units.filter(unit => !unit.metric && unit.code.startsWith('['));
    expect(nonmetric).toHaveLength(188);
    const validator = new UcumCodeValidator();
    for (const { code } of nonmetric) for (const prefix of prefixes) {
      expect(validator.validate(`${prefix}${code}`).valid, `${prefix}${code}`).toBe(false);
    }
  });

  it.each(['[NTU]', '[FNU]', '[NTU]/mL', '[FNU].m-1', '[NTU]{water sample}'])('accepts the new edition unit in %s', code => {
    expect(new UcumCodeValidator().validate(code, '2.2')).toEqual({ valid: true });
  });

  it.each(['m[NTU]', 'm[FNU]', '[ntu]', '[fnu]', 'mgDL', 'Torr', '__proto__', 'constructor', 'toString', 'hasOwnProperty',
    'm.__proto__', 'm.constructor'])('rejects %s without upstream console diagnostics', code => {
    const spies = (['log', 'warn', 'error', 'debug', 'info'] as const).map(method =>
      vi.spyOn(console, method).mockImplementation(() => undefined));
    try {
      expect(new UcumCodeValidator().validate(code)).toMatchObject({ valid: false });
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally { for (const spy of spies) spy.mockRestore(); }
  });

  it.each(['2.1', 'unknown', ''])('does not use cached 2.2 validity for requested edition %j', version => {
    const validator = new UcumCodeValidator();
    expect(validator.validate('[NTU]')).toEqual({ valid: true });
    expect(validator.validate('[NTU]', version)).toMatchObject({ validationComplete: false,
      reason: 'unsupported-edition', requestedVersion: version });
    expect(validator.validate('mgDL', version)).toMatchObject({ validationComplete: false });
    expect(validator.validate('µg', version)).toMatchObject({ valid: false });
    expect(validator.validate('[NTU]', '2.2')).toEqual({ valid: true });
    expect(validator.validate('mgDL', '2.2')).toMatchObject({ valid: false });
  });

  it('honours explicit editions on nested Coding datatypes and metadata, without treating Quantity.version as Coding.version', () => {
    const coding = { system: 'http://unitsofmeasure.org', code: 'mgDL', version: '2.1' };
    const resource = { resourceType: 'PlanDefinition', useContext: [{ code: { ...coding } }],
      meta: { security: [{ ...coding }] }, valueQuantity: { ...coding, value: 1 } };
    const issues = validateCodingHygiene(resource, [], new UcumCodeValidator(), '2.2');
    expect(issues.filter(issue => issue.code === 'terminology-ucum-unverified').map(issue => issue.path).sort())
      .toEqual(['PlanDefinition.meta.security[0].code', 'PlanDefinition.useContext[0].code.code']);
    expect(issues.filter(issue => issue.code === 'terminology-code-invalid').map(issue => issue.path))
      .toEqual(['PlanDefinition.valueQuantity.code']);
  });

  it('reuses a shared default singleton and LRU cache across calls', () => {
    const first = getDefaultUcumCodeValidator();
    const second = getDefaultUcumCodeValidator();
    expect(first).toBeInstanceOf(UcumCodeValidator);
    expect(first).toBe(second);

    const probeCode = 'mmol/L{singleton-cache-test}';
    expect(first.validate(probeCode)).toEqual({ valid: true });
    const internal = first as unknown as { ucumUtils: { validateUnitString: (code: string, suggestions: boolean) => unknown } };
    const parserSpy = vi.spyOn(internal.ucumUtils, 'validateUnitString');
    try {
      expect(second.validate(probeCode)).toEqual({ valid: true });
      const issues = validateCodingHygiene(
        { resourceType: 'Observation', valueQuantity: { system: 'http://unitsofmeasure.org', code: probeCode, value: 1 } },
        [],
      );
      expect(issues.filter(issue => issue.code === 'terminology-code-invalid')).toEqual([]);
      expect(parserSpy).not.toHaveBeenCalled();
    } finally {
      parserSpy.mockRestore();
    }
  });
});
