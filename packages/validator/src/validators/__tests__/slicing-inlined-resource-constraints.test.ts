import { describe, expect, it } from 'vitest';
import type { StructureDefinition } from '../../core/structure-definition-types';
import type { SliceDefinition } from '../slice-types';
import { ConstraintValidator } from '../constraint-validator';
import { validateSliceTypeProfileConstraints } from '../slicing-type-profile-constraints';

const expression = 'lineItem.sequence.first() = 1 and lineItem.sequence.last() = lineItem.sequence.count() and lineItem.sequence.isDistinct() and lineItem.sequence.all($this <= %resource.lineItem.sequence.count())';
const rule = { key: 'line-item-seq', severity: 'error' as const, human: 'Consecutive line items', expression };
const invoiceUrl = 'https://example.test/invoice';
const bundleProfile: StructureDefinition = {
  resourceType: 'StructureDefinition', url: 'https://example.test/invoice-bundle', name: 'InvoiceBundle',
  status: 'active', type: 'Bundle', kind: 'resource', abstract: false,
  snapshot: { element: [
    { id: 'Bundle', path: 'Bundle' },
    { id: 'Bundle.entry.resource', path: 'Bundle.entry.resource',
      type: [{ code: 'Resource', profile: [invoiceUrl] }], constraint: [rule] },
  ] },
};
const invoiceProfile: StructureDefinition = { ...bundleProfile, url: invoiceUrl, type: 'Invoice',
  snapshot: { element: [{ id: 'Invoice', path: 'Invoice', constraint: [{ ...rule }] }] },
};
const slice: SliceDefinition = { sliceName: 'Invoices', path: 'Bundle.entry.resource', min: 0, max: '*',
  type: [{ code: 'Resource', profile: [bundleProfile.url] }],
};

async function validate(sequence: number, declaredOnParent = false) {
  const value = { resourceType: 'Bundle', type: 'collection', entry: [
    { resource: { resourceType: 'Invoice', status: 'issued', lineItem: [{ sequence }] } },
  ] };
  const root = { resourceType: 'Bundle', type: 'collection', entry: [{ resource: value }] };
  const parent = declaredOnParent ? { ...bundleProfile, differential: bundleProfile.snapshot } : bundleProfile;
  return validateSliceTypeProfileConstraints(value, slice, 'Bundle.entry[0].resource', 'R4',
    async canonical => canonical === invoiceUrl ? invoiceProfile : parent,
    new ConstraintValidator(), root, undefined, true);
}

describe('inlined resource rules through a slice type profile', () => {
  it('validates the embedded Invoice in a nested Bundle using its verified root-rule owner', async () => {
    await expect(validate(1)).resolves.toEqual([]);
  });

  it('still rejects nonconsecutive Invoice line items', async () => {
    await expect(validate(2)).resolves.toEqual([expect.objectContaining({
      severity: 'error', ruleId: 'line-item-seq', path: 'Bundle.entry[0].resource.entry[0].resource',
    })]);
  });

  it('keeps an explicitly declared parent rule in the parent context', async () => {
    await expect(validate(1, true)).resolves.toEqual([expect.objectContaining({
      severity: 'error', ruleId: 'line-item-seq',
    })]);
  });
});
