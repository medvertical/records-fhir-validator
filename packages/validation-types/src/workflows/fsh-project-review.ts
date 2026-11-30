import { z } from 'zod';

export interface ProjectComparisonInput { basisSha256: string; stage: string; members: readonly { key: string; effective: boolean }[]; entityKeys: string[] }
export function compareProjectReports(before: ProjectComparisonInput, after: ProjectComparisonInput) {
  const differences = {
    basis: before.basisSha256 !== after.basisSha256,
    stage: before.stage !== after.stage,
    sources: JSON.stringify([...before.entityKeys].sort()) !== JSON.stringify([...after.entityKeys].sort()),
  };
  if (differences.basis || differences.stage || differences.sources) {
    return { status: 'not-comparable' as const, reason: 'basis-stage-or-source-membership-changed', differences };
  }
  const counts = (members: readonly { key: string; effective: boolean }[]) => {
    const result = new Map<string, number>();
    for (const member of members.filter(item => item.effective)) result.set(member.key, (result.get(member.key) ?? 0) + 1);
    return result;
  };
  const left = counts(before.members), right = counts(after.members);
  const changes = [...new Set([...left.keys(), ...right.keys()])].sort().map(key => ({ key,
    unchanged: Math.min(left.get(key) ?? 0, right.get(key) ?? 0),
    added: Math.max(0, (right.get(key) ?? 0) - (left.get(key) ?? 0)),
    removed: Math.max(0, (left.get(key) ?? 0) - (right.get(key) ?? 0)) }));
  return { status: 'comparable' as const, changes, clinicalResolutionProven: false,
    counts: changes.reduce((sum, row) => ({ added: sum.added + row.added, removed: sum.removed + row.removed,
      unchanged: sum.unchanged + row.unchanged }), { added: 0, removed: 0, unchanged: 0 }) };
}


const digest = z.string().regex(/^[a-f0-9]{64}$/);
const reviewSchema = z.object({
  schema: z.literal('records.fsh-project.v1'), stage: z.enum(['generated', 'server-readback']),
  inputsUnchanged: z.literal(true), cleanupConfirmed: z.literal(true), basisSha256: digest,
  entityKeys: z.array(digest).max(64),
  members: z.array(z.object({ key: digest, effective: z.boolean() })).max(100_000),
});

/** Consume only comparison keys. Diagnostics and resource contents are never rendered or saved. */
export function parseProjectComparison(value: unknown): ProjectComparisonInput {
  const parsed = reviewSchema.parse(value);
  return { basisSha256: parsed.basisSha256, stage: parsed.stage, entityKeys: parsed.entityKeys, members: parsed.members };
}
