import type { BoundedLruCache } from '../cache/bounded-lru-cache.js';
import type { ProfileSourceContext } from '../persistence/index.js';

export interface MissingProfileCacheContext {
  missingProfileCache?: BoundedLruCache<string, number>;
  profileSourceContext?: ProfileSourceContext;
  autoDownload: boolean;
  bypassScopedLookup?: boolean;
  retainUnavailableFailures?: boolean;
  refreshHostProfile?: boolean;
  canCache?(): boolean;
}

const MISSING_PROFILE_NEGATIVE_CACHE_TTL_MS = 30_000;

function allowsMissingProfileCache(ctx: MissingProfileCacheContext): boolean {
  return Boolean(
    ctx.missingProfileCache
    && (ctx.canCache?.() ?? true)
    && !ctx.retainUnavailableFailures
    && !ctx.refreshHostProfile,
  );
}

function missingProfileCacheKey(ctx: MissingProfileCacheContext, cacheKey: string): string {
  const scope = ctx.profileSourceContext;
  return `${cacheKey}|org:${scope?.organizationId ?? ''}|srv:${scope?.serverId ?? ''}|snap:${scope?.terminologySnapshotSha256 ?? ''}|auto:${ctx.autoDownload ? 1 : 0}|bypass:${ctx.bypassScopedLookup ? 1 : 0}`;
}

export function isRecentlyMissingProfile(ctx: MissingProfileCacheContext, cacheKey: string): boolean {
  if (!allowsMissingProfileCache(ctx)) return false;
  const key = missingProfileCacheKey(ctx, cacheKey);
  const recordedAt = ctx.missingProfileCache!.get(key);
  if (recordedAt === undefined) return false;
  if (Date.now() - recordedAt <= MISSING_PROFILE_NEGATIVE_CACHE_TTL_MS) return true;
  ctx.missingProfileCache!.delete(key);
  return false;
}

export function recordMissingProfile(ctx: MissingProfileCacheContext, cacheKey: string): void {
  if (!allowsMissingProfileCache(ctx)) return;
  ctx.missingProfileCache!.set(missingProfileCacheKey(ctx, cacheKey), Date.now());
}

export function clearMissingProfile(ctx: MissingProfileCacheContext, cacheKey: string): void {
  ctx.missingProfileCache?.delete(missingProfileCacheKey(ctx, cacheKey));
}
