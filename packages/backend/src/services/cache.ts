import { Redis } from '@upstash/redis';
import { CACHE_LOCK, CACHE_MEMORY, CACHE_TTL } from '../constants/cache';
import { freshSince, guardWrite, inFlightKey, isBackground } from './background';

/**
 * Cache entry with optional Soft and Hard TTL for Stale-While-Revalidate (SWR) support.
 */
interface CacheEntry<T = unknown> {
  data: T;
  cachedAt: number;
  ttl: number;
  softTtl?: number;
  hardTtl?: number;
  /** Stored by a fresh run. What a visitor stores at the same time can be built from older values. */
  fresh?: true;
}

/**
 * SWR caching options defining fresh duration and stale grace period.
 */
export interface SwrOptions<T = unknown> {
  /** Duration in seconds that data is considered 100% fresh (e.g. 60s), or dynamic resolver. */
  softTtlSeconds: number | ((data: T) => number);
  /** Maximum retention duration in seconds before hard eviction in Redis/Memory (e.g. 86400s), or dynamic resolver. */
  hardTtlSeconds: number | ((data: T) => number);
  /** Mutex lock duration for background revalidation to prevent thundering herd (defaults to 30s). */
  lockTtlSeconds?: number;
  /** Whether to cache null or undefined results (defaults to false to prevent caching 404s/transient errors). */
  cacheNull?: boolean;
  /** Optional predicate to determine whether the returned data is complete and suitable for SWR caching. */
  shouldCache?: (data: T) => boolean;
  /** When true, an authoritative null result retires (deletes) the stale cache entry instead of preserving it. */
  retireOnNull?: boolean;
}

/** Cache lookup outcome status. */
export type CacheStatus = 'HIT' | 'STALE' | 'MISS';

/** Result returned by the SWR caching wrapper. */
export interface SwrResult<T> {
  data: T;
  status: CacheStatus;
  ageSeconds: number;
}

/**
 * Operational telemetry metrics for cache hits, misses, and SWR revalidations.
 */
export interface CacheStats {
  hits: number;
  misses: number;
  staleHits: number;
  revalidationsTriggered: number;
  singleflightCoalesced: number;
  total: number;
  hitRatioPercentage: string;
}

/**
 * Unified interface for backend cache service.
 */
export interface ICacheService {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  flush(pattern?: string): Promise<number>;
  /** Whether values go to Redis. With a time: whether they have done so without a break since then. */
  isConnected(since?: number): boolean;
  getStats(): CacheStats;

  /**
   * Stale-While-Revalidate (SWR) executor with background revalidation and singleflight deduplication.
   */
  swr<T>(key: string, fetcher: () => Promise<T>, options: SwrOptions<T>): Promise<SwrResult<T>>;
  acquireLock(key: string, ttlSeconds: number, ownerToken?: string): Promise<string | null>;
  releaseLock(key: string, ownerToken?: string): Promise<boolean>;
}

/**
 * In-memory singleflight coordinator to coalesce concurrent requests for the exact same key.
 */
class Singleflight {
  private inFlight = new Map<string, Promise<unknown>>();

  async do<T>(key: string, fn: () => Promise<T>): Promise<{ result: T; coalesced: boolean }> {
    const existing = this.inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      const result = await existing;
      return { result, coalesced: true };
    }

    const promise = fn().finally(() => {
      this.inFlight.delete(key);
    });

    this.inFlight.set(key, promise);
    const result = await promise;
    return { result, coalesced: false };
  }
}

/**
 * Base abstract cache service with common SWR logic and metric calculations.
 */
abstract class BaseCacheService implements ICacheService {
  protected hits = 0;
  protected misses = 0;
  protected staleHits = 0;
  protected revalidationsTriggered = 0;
  protected singleflightCoalesced = 0;
  protected singleflight = new Singleflight();

  abstract get<T>(key: string): Promise<T | null>;
  abstract set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
  abstract isConnected(since?: number): boolean;
  abstract acquireLock(key: string, ttlSeconds: number, ownerToken?: string): Promise<string | null>;
  abstract releaseLock(key: string, ownerToken?: string): Promise<boolean>;
  abstract getEntry<T>(key: string): Promise<CacheEntry<T> | null>;
  abstract setSwr<T>(key: string, value: T, options: SwrOptions<T>): Promise<void>;

  protected abstract delDirect(key: string): Promise<void>;
  protected abstract flushDirect(pattern?: string): Promise<number>;

  /**
   * Coordinated cache deletion: when invalidating a core service key, also invalidate its SWR route counterpart.
   */
  async del(key: string): Promise<void> {
    if (key === 'f1:next-race') {
      await this.delDirect('f1:swr:races:next').catch(() => {});
    } else if (key.startsWith('f1:schedule:')) {
      const season = key.replace('f1:schedule:', '');
      await this.delDirect(`f1:swr:races:schedule:${season}`).catch(() => {});
    }
    await this.delDirect(key);
  }

  /**
   * Coordinated pattern flush: also cleans corresponding SWR counterpart namespaces.
   */
  async flush(pattern?: string): Promise<number> {
    let count = await this.flushDirect(pattern);
    if (pattern === 'f1:schedule:*' || pattern === 'f1:schedule*') {
      count += await this.flushDirect('f1:swr:races:schedule:*');
    }
    return count;
  }

  /**
   * Stale-While-Revalidate pattern implementation.
   * Delivers zero cold-start latency by instantly returning stale data while asynchronously
   * revalidating in the background under singleflight mutex protection.
   */
  async swr<T>(
    key: string,
    fetcher: () => Promise<T>,
    options: SwrOptions<T>
  ): Promise<SwrResult<T>> {
    const entry = await this.getEntry<T>(key);
    const now = Date.now();

    if (entry) {
      const softTtlSec =
        typeof options.softTtlSeconds === 'function'
          ? options.softTtlSeconds(entry.data)
          : (entry.softTtl ?? entry.ttl);
      const hardTtlSec =
        typeof options.hardTtlSeconds === 'function'
          ? options.hardTtlSeconds(entry.data)
          : (entry.hardTtl ?? entry.ttl);

      const softTtl = softTtlSec * 1000;
      const hardTtl = hardTtlSec * 1000;
      const ageMs = Math.max(0, now - entry.cachedAt);
      const ageSeconds = Math.floor(ageMs / 1000);

      // Case 1: Fresh Cache HIT
      if (ageMs < softTtl) {
        this.hits++;
        return { data: entry.data, status: 'HIT', ageSeconds };
      }

      // Case 2: Stale Cache HIT (serve instantly, revalidate asynchronously)
      if (ageMs < hardTtl) {
        this.staleHits++;
        this.triggerBackgroundRevalidation(key, fetcher, options);
        return { data: entry.data, status: 'STALE', ageSeconds };
      }
    }

    // Case 3: Cache MISS (un-cached or expired past hard TTL)
    this.misses++;
    const { result, coalesced } = await this.singleflight.do<T>(inFlightKey(key), async () => {
      const store = guardWrite(key);
      // Coordinate across distributed instances via lock. Visitors do not wait for the one of background work.
      const lockKey = isBackground() ? `miss:background:${key}` : `miss:${key}`;
      const lockToken = await this.acquireLock(lockKey, CACHE_LOCK.MISS_LOCK_TTL_SECONDS);
      if (!lockToken) {
        // Another instance is fetching this key right now; wait briefly and check cache
        for (let attempt = 0; attempt < CACHE_LOCK.MISS_RETRIES; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, CACHE_LOCK.MISS_BACKOFF_MS));
          const existing = await this.getEntry<T>(key);
          if (existing) {
            return existing.data;
          }
        }
      }

      try {
        const freshData = await fetcher();
        // Only a fresh read can get here while an older entry is still stored
        await this.storeSwr(key, freshData, options, store, freshSince() !== undefined);
        return freshData;
      } finally {
        if (lockToken) {
          await this.releaseLock(lockKey, lockToken).catch(() => {});
        }
      }
    });

    if (coalesced) {
      this.singleflightCoalesced++;
    }

    return { data: result, status: 'MISS', ageSeconds: 0 };
  }

  private async storeSwr<T>(
    key: string,
    data: T,
    options: SwrOptions<T>,
    store: ReturnType<typeof guardWrite>,
    replacesOldEntry: boolean
  ): Promise<void> {
    // If authoritative null returned for next-race or retireOnNull, delete stale entry
    if (replacesOldEntry && data === null && (options.retireOnNull || key === 'f1:swr:races:next')) {
      await store(() => this.del(key));
      return;
    }

    const canCache =
      (options.shouldCache ? options.shouldCache(data) : true) &&
      ((data !== null && data !== undefined) || options.cacheNull);

    if (canCache) {
      await store(() => this.setSwr(key, data, options));
    }
  }

  /**
   * Asynchronously triggers background revalidation under a distributed/in-memory lock.
   */
  protected triggerBackgroundRevalidation<T>(
    key: string,
    fetcher: () => Promise<T>,
    options: SwrOptions<T>
  ): void {
    const lockTtl = options.lockTtlSeconds ?? CACHE_LOCK.DEFAULT_TTL_SECONDS;

    (async () => {
      const lockToken = await this.acquireLock(key, lockTtl);
      if (!lockToken) {
        return; // Another worker or request is actively revalidating this key
      }

      this.revalidationsTriggered++;
      try {
        // Coordinate revalidation with foreground fetches using the shared Singleflight map
        await this.singleflight.do(inFlightKey(key), async () => {
          const store = guardWrite(key);
          const freshData = await fetcher();
          await this.storeSwr(key, freshData, options, store, true);
          return freshData;
        });
      } catch (err) {
        console.warn(
          `[Cache:SWR] Background revalidation failed for "${key}":`,
          err instanceof Error ? err.message : err
        );
      } finally {
        await this.releaseLock(key, lockToken).catch(() => {});
      }
    })().catch((err) => {
      console.error(`[Cache:SWR] Unhandled background revalidation error for "${key}":`, err);
    });
  }

  getStats(): CacheStats {
    const total = this.hits + this.misses + this.staleHits;
    const ratio = total > 0 ? (((this.hits + this.staleHits) / total) * 100).toFixed(1) : '0.0';

    return {
      hits: this.hits,
      misses: this.misses,
      staleHits: this.staleHits,
      revalidationsTriggered: this.revalidationsTriggered,
      singleflightCoalesced: this.singleflightCoalesced,
      total,
      hitRatioPercentage: `${ratio}%`,
    };
  }
}

function createEntry<T>(data: T, ttl: number): CacheEntry<T> {
  const entry: CacheEntry<T> = { data, cachedAt: Date.now(), ttl };
  if (freshSince() !== undefined) entry.fresh = true;
  return entry;
}

/** Whether a fresh read has to load the value again. Finished seasons are kept for 30 days and no longer change. */
function isOutdated(entry: CacheEntry): boolean {
  const since = freshSince();
  if (since === undefined || entry.ttl >= CACHE_TTL.THIRTY_DAYS) return false;
  return entry.cachedAt < since || !entry.fresh;
}

function createSwrEntry<T>(value: T, options: SwrOptions<T>): CacheEntry<T> {
  const { softTtlSeconds, hardTtlSeconds } = options;
  const softTtl = typeof softTtlSeconds === 'function' ? softTtlSeconds(value) : softTtlSeconds;
  const hardTtl = typeof hardTtlSeconds === 'function' ? hardTtlSeconds(value) : hardTtlSeconds;
  return { ...createEntry(value, hardTtl), softTtl, hardTtl };
}

// ── In-Memory Cache ───────────────────────────────────────────────────────────

class MemoryCacheService extends BaseCacheService {
  private store = new Map<string, { json: string; expiresAt: number }>();
  private locks = new Map<string, { token: string; expiresAt: number }>();

  constructor(private readonly maxEntries = Infinity) {
    super();
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = await this.getEntry<T>(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    this.hits++;
    return entry.data;
  }

  async getEntry<T>(key: string): Promise<CacheEntry<T> | null> {
    const item = this.store.get(key);
    if (!item) {
      return null;
    }

    if (Date.now() > item.expiresAt) {
      this.store.delete(key);
      return null;
    }

    try {
      const entry = JSON.parse(item.json) as CacheEntry<T>;
      return isOutdated(entry) ? null : entry;
    } catch {
      this.store.delete(key);
      return null;
    }
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    this.putEntry(key, createEntry(value, ttlSeconds), ttlSeconds);
  }

  async setSwr<T>(key: string, value: T, options: SwrOptions<T>): Promise<void> {
    const entry = createSwrEntry(value, options);
    this.putEntry(key, entry, entry.ttl);
  }

  /** Stores an entry, evicting the oldest one when full. Entries over maxChars are not kept. */
  putEntry(key: string, entry: CacheEntry, keepSeconds: number, maxChars = Infinity): void {
    this.store.delete(key);
    const json = JSON.stringify(entry);
    if (json.length > maxChars) return;

    if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { json, expiresAt: Date.now() + keepSeconds * 1000 });
  }

  async acquireLock(key: string, ttlSeconds: number, ownerToken?: string): Promise<string | null> {
    const now = Date.now();
    const token = ownerToken ?? `${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const existing = this.locks.get(key);
    if (existing && existing.expiresAt > now) {
      return null;
    }
    this.locks.set(key, { token, expiresAt: now + ttlSeconds * 1000 });
    return token;
  }

  async releaseLock(key: string, ownerToken?: string): Promise<boolean> {
    const existing = this.locks.get(key);
    if (!existing) return true;
    if (!ownerToken || existing.token === ownerToken) {
      this.locks.delete(key);
      return true;
    }
    return false;
  }

  async delDirect(key: string): Promise<void> {
    this.store.delete(key);
    this.locks.delete(key);
  }

  async flushDirect(pattern?: string): Promise<number> {
    if (!pattern || pattern === '*') {
      const count = this.store.size;
      this.store.clear();
      this.locks.clear();
      return count;
    }

    const prefix = pattern.replace('*', '');
    let deletedCount = 0;

    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
        deletedCount++;
      }
    }

    return deletedCount;
  }

  isConnected(): boolean {
    return true;
  }
}

// ── Upstash Redis Service ─────────────────────────────────────────────────────

/**
 * Redis cache with a small in-process layer in front of it.
 *
 * The in-process layer answers repeated reads without spending Redis commands or bandwidth, and it
 * takes over completely while Redis is unavailable, for example when the plan quota is exhausted.
 */
class RedisCacheService extends BaseCacheService {
  private client: Redis;
  private connected = false;
  private memory = new MemoryCacheService(CACHE_MEMORY.MAX_ENTRIES);
  private retryRedisAt = 0;

  constructor(url: string, token: string) {
    super();
    this.client = new Redis({
      url,
      token,
      retry: { retries: 1, backoff: () => CACHE_LOCK.MISS_BACKOFF_MS },
      signal: () => AbortSignal.timeout(CACHE_LOCK.REDIS_PING_TIMEOUT_MS),
    });
  }

  async ping(): Promise<boolean> {
    try {
      this.connected = (await this.client.ping()) === 'PONG' && Date.now() >= this.retryRedisAt;
    } catch {
      this.connected = false;
    }
    return this.connected;
  }

  /**
   * Runs a Redis command, or the in-process equivalent while Redis is unavailable.
   * After a failure Redis is left alone for a while instead of slowing down every request.
   */
  private async withRedis<T>(command: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    if (Date.now() < this.retryRedisAt) return fallback();

    try {
      const result = await command();
      // A command from before a failure can succeed after it. The pause goes on, and values stay in memory meanwhile.
      if (Date.now() >= this.retryRedisAt) {
        if (!this.connected) console.log('[Cache] Redis is available again.');
        this.connected = true;
      }
      return result;
    } catch (err) {
      this.retryRedisAt = Date.now() + CACHE_MEMORY.REDIS_RETRY_SECONDS * 1000;
      this.connected = false;
      const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      console.warn(`[Cache] Redis unavailable, using memory for ${CACHE_MEMORY.REDIS_RETRY_SECONDS}s: ${reason}`);
      return fallback();
    }
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = await this.getEntry<T>(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    this.hits++;
    return entry.data;
  }

  async getEntry<T>(key: string): Promise<CacheEntry<T> | null> {
    const local = await this.memory.getEntry<T>(key);
    if (local) return local;

    return this.withRedis(
      async () => {
        const entry = await this.client.get<CacheEntry<T>>(key);
        if (!entry || isOutdated(entry)) return null;
        // A newer value can have been stored while Redis was answering
        const newer = await this.memory.getEntry<T>(key);
        if (newer && newer.cachedAt > entry.cachedAt) return newer;
        this.remember(key, entry);
        return entry;
      },
      async () => null
    );
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.store(key, createEntry(value, ttlSeconds));
  }

  async setSwr<T>(key: string, value: T, options: SwrOptions<T>): Promise<void> {
    await this.store(key, createSwrEntry(value, options));
  }

  private async store(key: string, entry: CacheEntry): Promise<void> {
    // A fresh value goes to Redis even then, or the longer-lived old one there would come back after it
    if (entry.ttl <= CACHE_MEMORY.MEMORY_ONLY_TTL_SECONDS && !entry.fresh) {
      this.memory.putEntry(key, entry, entry.ttl);
      return;
    }
    await this.withRedis(
      async () => {
        await this.client.set(key, entry, { ex: entry.ttl });
        this.remember(key, entry);
      },
      async () => this.memory.putEntry(key, entry, entry.ttl)
    );
  }

  /** Keeps a short-lived local copy of a value stored in Redis, unless it is too large. */
  private remember(key: string, entry: CacheEntry): void {
    const remainingSeconds = entry.ttl - (Date.now() - entry.cachedAt) / 1000;
    this.memory.putEntry(
      key,
      entry,
      Math.min(remainingSeconds, CACHE_MEMORY.MAX_AGE_SECONDS),
      CACHE_MEMORY.MAX_ENTRY_CHARS
    );
  }

  async acquireLock(key: string, ttlSeconds: number, ownerToken?: string): Promise<string | null> {
    const token = ownerToken ?? `${Date.now()}:${Math.random().toString(36).slice(2)}`;
    return this.withRedis(
      async () => {
        const res = await this.client.set(`f1:lock:revalidate:${key}`, token, { nx: true, ex: ttlSeconds });
        return res === 'OK' ? token : null;
      },
      () => this.memory.acquireLock(key, ttlSeconds, token)
    );
  }

  async releaseLock(key: string, ownerToken?: string): Promise<boolean> {
    return this.withRedis(
      async () => {
        const lockKey = `f1:lock:revalidate:${key}`;
        if (!ownerToken) {
          await this.client.del(lockKey);
          return true;
        }
        const lua = `
          if redis.call("get", KEYS[1]) == ARGV[1] then
            return redis.call("del", KEYS[1])
          else
            return 0
          end
        `;
        return (await this.client.eval(lua, [lockKey], [ownerToken])) === 1;
      },
      () => this.memory.releaseLock(key, ownerToken)
    );
  }

  protected async delDirect(key: string): Promise<void> {
    await this.memory.delDirect(key);
    await this.withRedis(
      async () => {
        await this.client.del(key);
      },
      async () => {}
    );
  }

  protected async flushDirect(pattern?: string): Promise<number> {
    const localCount = await this.memory.flushDirect(pattern);
    return this.withRedis(
      async () => {
        const keys = await this.client.keys(pattern ?? 'f1:*');
        if (keys.length > 0) await this.client.del(...keys);
        return keys.length;
      },
      async () => localCount
    );
  }

  isConnected(since = Date.now()): boolean {
    return this.connected && this.retryRedisAt <= since;
  }
}

// ── Singleton Export ──────────────────────────────────────────────────────────

let cacheInstance: BaseCacheService = new MemoryCacheService();

export async function connectRedis(): Promise<void> {
  const url = process.env['UPSTASH_REDIS_REST_URL'];
  const token = process.env['UPSTASH_REDIS_REST_TOKEN'];

  if (!url || !token) {
    console.log('[Cache] No Redis credentials found. Running in-memory cache.');
    cacheInstance = new MemoryCacheService();
    return;
  }

  try {
    const redisService = new RedisCacheService(url, token);
    const ok = await redisService.ping();
    // Also without an answer: it works from its own memory and connects by itself when Redis is back
    cacheInstance = redisService;
    if (ok) console.log('[Cache] Upstash Redis connected successfully.');
    else console.warn('[Cache] Upstash Redis does not answer. Using memory until it is back.');
  } catch (err) {
    console.warn(
      '[Cache] Redis cannot be used with these settings. Falling back to in-memory cache:',
      err instanceof Error ? err.message : err
    );
    cacheInstance = new MemoryCacheService();
  }
}

/** Redis is set up, but its client could not be created, so only this process knows what the cache holds. */
export function isRedisMissing(): boolean {
  const isConfigured = process.env['UPSTASH_REDIS_REST_URL'] && process.env['UPSTASH_REDIS_REST_TOKEN'];
  return Boolean(isConfigured) && !(cacheInstance instanceof RedisCacheService);
}

/** Proxy object delegating calls dynamically to active cacheInstance */
export const cache: ICacheService = {
  get: <T>(key: string) => cacheInstance.get<T>(key),
  set: (key: string, value: unknown, ttlSeconds: number) => cacheInstance.set(key, value, ttlSeconds),
  del: (key: string) => cacheInstance.del(key),
  flush: (pattern?: string) => cacheInstance.flush(pattern),
  isConnected: (since?: number) => cacheInstance.isConnected(since),
  getStats: () => cacheInstance.getStats(),
  swr: <T>(key: string, fetcher: () => Promise<T>, options: SwrOptions<T>) =>
    cacheInstance.swr(key, fetcher, options),
  acquireLock: (key: string, ttlSeconds: number, ownerToken?: string) =>
    cacheInstance.acquireLock(key, ttlSeconds, ownerToken),
  releaseLock: (key: string, ownerToken?: string) => cacheInstance.releaseLock(key, ownerToken),
};
