import { cache } from '../cache';
import {
  BackgroundPausedError,
  allParts,
  backgroundRefusal,
  backgroundReserve,
  guardWrite,
  inFlightKey,
  isBackground,
  pauseBackground,
  spendBackgroundRequest,
} from '../background';
import { CACHE_TTL, JOLPICA_LIMITS, JOLPICA_USER_AGENT, DEFAULT_URLS } from '../../constants';
export {
  getCurrentSeason,
  isRaceWeekend,
  getNextRaceTTL,
  getStandingsTTL,
  getUpcomingRaceTTL,
} from '../../utils/season';

export const BASE_URL = DEFAULT_URLS.JOLPICA_BASE;

export const TTL = {
  SCHEDULE_CURRENT: CACHE_TTL.SIX_HOURS,
  SCHEDULE_PAST: CACHE_TTL.ONE_DAY,
  /** A driver's result in a finished season and the totals of a finished career */
  FINISHED_SEASON: CACHE_TTL.THIRTY_DAYS,
  RACE_WITH_RESULTS: CACHE_TTL.ONE_DAY,
  PIT_STOPS: CACHE_TTL.ONE_DAY,
  LAPS: CACHE_TTL.ONE_DAY,
  H2H: CACHE_TTL.ONE_DAY,
  NEGATIVE_CACHE: CACHE_TTL.FIVE_MINUTES,
  CONSTRUCTOR_PROFILE: CACHE_TTL.FIVE_MINUTES,
} as const;

// ── Jolpica API Response Schema Definitions ──────────────────────────────────

export interface JolpicaResponse<TableKey extends string, TableType> {
  MRData: {
    xmlns: string;
    series: string;
    url: string;
    limit: string;
    offset: string;
    total: string;
  } & {
    [key in TableKey]: TableType;
  };
}

// ── HTTP Fetch Helper with Throttled Queue & Resilient Backoff ──────────────

interface JolpicaQueueItem {
  url: string;
  options: RequestInit;
  retries: number;
  timeoutMs: number;
  /** Set by the caller, because a timer of any other request can send the item. */
  background: boolean;
  /** Of the background budget, also set by the caller. */
  reserve: number;
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
}

const VISITOR_QUEUE: JolpicaQueueItem[] = [];
/** Sent only while no visitor is waiting. */
const BACKGROUND_QUEUE: JolpicaQueueItem[] = [];
let activeJolpicaCount = 0;
const MAX_JOLPICA_CONCURRENCY = JOLPICA_LIMITS.MAX_CONCURRENCY;
const MIN_JOLPICA_INTERVAL_MS = JOLPICA_LIMITS.MIN_INTERVAL_MS;
const MAX_JOLPICA_QUEUE_CAPACITY = JOLPICA_LIMITS.MAX_QUEUE_CAPACITY;
let nextScheduledJolpicaTime = 0;
/** After a 429 nothing is sent until this time. */
let jolpicaPausedUntil = 0;

/** Remembers the pause Jolpica asks for. Returns false when the answer does not name one. */
function pauseJolpica(res: Response): boolean {
  const seconds = Number(res.headers.get('retry-after'));
  if (!(seconds > 0)) return false;
  const pauseMs = Math.min(seconds * 1000, JOLPICA_LIMITS.MAX_PAUSE_MS);
  jolpicaPausedUntil = Math.max(jolpicaPausedUntil, Date.now() + pauseMs);
  console.warn(`[Jolpica] Rate limit reached, no requests for ${Math.round(pauseMs / 1000)}s.`);
  return true;
}

/**
 * Waits out a short pause and throws during a long one. The pause is checked again after waiting, because
 * another request can extend it. Each waiting request takes its own slot, so they do not leave all at once.
 */
async function waitForJolpicaPause(url: string): Promise<void> {
  for (let now = Date.now(); now < jolpicaPausedUntil; now = Date.now()) {
    const pauseMs = jolpicaPausedUntil - now;
    if (pauseMs > JOLPICA_LIMITS.MAX_PAUSE_WAIT_MS) {
      throw new Error(`Jolpica API error: 429, paused for ${Math.ceil(pauseMs / 1000)}s — ${url}`);
    }
    const slot = Math.max(jolpicaPausedUntil, nextScheduledJolpicaTime);
    nextScheduledJolpicaTime = slot + MIN_JOLPICA_INTERVAL_MS;
    await new Promise((r) => setTimeout(r, slot - now));
  }
}

function enqueueJolpicaRequest(
  url: string,
  options: RequestInit = {},
  retries = 3,
  timeoutMs = 10000
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const background = isBackground();
    if (background && BACKGROUND_QUEUE.length >= JOLPICA_LIMITS.MAX_BACKGROUND_WAITING) {
      reject(new BackgroundPausedError(`${BACKGROUND_QUEUE.length} background requests are already waiting for Jolpica.`));
      return;
    }
    if (!background && VISITOR_QUEUE.length >= MAX_JOLPICA_QUEUE_CAPACITY) {
      reject(new Error(`Jolpica request queue is full (${MAX_JOLPICA_QUEUE_CAPACITY} items pending). Server overloaded.`));
      return;
    }
    const queue = background ? BACKGROUND_QUEUE : VISITOR_QUEUE;
    queue.push({ url, options, retries, timeoutMs, background, reserve: backgroundReserve(), resolve, reject });
    processJolpicaQueue();
  });
}

/** Takes the next request to send. Background requests that would be refused are answered here, without a time slot. */
function takeNextItem(): JolpicaQueueItem | undefined {
  const visitor = VISITOR_QUEUE.shift();
  if (visitor) return visitor;
  for (let item = BACKGROUND_QUEUE.shift(); item; item = BACKGROUND_QUEUE.shift()) {
    const refusal = backgroundRefusal(item.reserve);
    if (!refusal) return item;
    item.reject(refusal);
  }
  return undefined;
}

function processJolpicaQueue(): void {
  if (activeJolpicaCount >= MAX_JOLPICA_CONCURRENCY) return;
  const item = takeNextItem();
  if (!item) return;

  const now = Date.now();
  const scheduledTime = Math.max(now, nextScheduledJolpicaTime);
  nextScheduledJolpicaTime = scheduledTime + MIN_JOLPICA_INTERVAL_MS;
  const delay = Math.max(0, scheduledTime - now);

  activeJolpicaCount++;

  setTimeout(async () => {
    try {
      let lastError: unknown;
      for (let attempt = 0; attempt <= item.retries; attempt++) {
        // First, so that background work leaves at a pause instead of holding a place in the queue
        if (item.background) spendBackgroundRequest(item.reserve);
        await waitForJolpicaPause(item.url);
        try {
          const signal = AbortSignal.timeout(item.timeoutMs);
          const res = await fetch(item.url, { ...item.options, signal });
          const paused = res.status === 429 && pauseJolpica(res);
          if (res.status === 429) {
            pauseBackground(Number(res.headers.get('retry-after')));
            if (item.background) {
              await res.body?.cancel().catch(() => {});
              item.reject(new BackgroundPausedError(`Jolpica API error: 429 — ${item.url}`));
              return;
            }
          }
          if ((res.status === 429 || res.status >= 500) && attempt < item.retries) {
            await res.body?.cancel().catch(() => {});
            if (paused) continue;
            const backoff = 700 * Math.pow(1.5, attempt) + Math.random() * 200;
            console.warn(
              `[Jolpica] HTTP ${res.status} for ${item.url}. Backing off ${Math.round(backoff)}ms (attempt ${attempt + 1}/${item.retries})...`
            );
            await new Promise((r) => setTimeout(r, backoff));
            continue;
          }
          item.resolve(res);
          return;
        } catch (err) {
          lastError = err;
          if (attempt < item.retries) {
            const backoff = 700 * Math.pow(1.5, attempt);
            console.warn(`[Jolpica] Network error for ${item.url}. Retrying in ${Math.round(backoff)}ms...`);
            await new Promise((r) => setTimeout(r, backoff));
          }
        }
      }
      item.reject(lastError ?? new Error(`Failed to fetch ${item.url}`));
    } catch (err) {
      item.reject(err);
    } finally {
      activeJolpicaCount--;
      processJolpicaQueue();
    }
  }, delay);
}

export async function jolpicaFetch<T>(path: string, timeoutMs = 10000, retries = 3): Promise<T> {
  const [pathnameRaw, query] = path.split('?', 2);
  const pathname = pathnameRaw.endsWith('.json') ? pathnameRaw.slice(0, -5) : pathnameRaw;
  const url = `${BASE_URL}${pathname}.json${query ? `?${query}` : ''}`;
  const res = await enqueueJolpicaRequest(url, { headers: { 'User-Agent': JOLPICA_USER_AGENT } }, retries, timeoutMs);

  if (!res.ok) {
    throw new Error(`Jolpica API error: ${res.status} — ${url}`);
  }

  const data = await res.json();
  return data as T;
}

/**
 * Executes an async mapper function over an array with limited concurrency.
 */
export async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const i = index++;
      try {
        results[i] = await fn(items[i]);
      } catch (err) {
        // The result is lost, so the remaining items would only use up the budget
        if (isBackground()) index = items.length;
        throw err;
      }
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await allParts(workers);
  return results;
}

// ── Cache-Aside Wrapper with Stampede & Negative Caching Protection ─────────

export interface NegativeCacheSentinel {
  __negativeCache: true;
}

export function isNegativeCacheSentinel(val: unknown): val is NegativeCacheSentinel {
  return (
    typeof val === 'object' &&
    val !== null &&
    '__negativeCache' in val &&
    (val as NegativeCacheSentinel).__negativeCache
  );
}

const inFlight = new Map<string, Promise<unknown>>();

export type TTLResolver<T> = number | ((data: T) => number | Promise<number>);

export interface CachedFetchOptions<T> {
  negativeTtl?: number;
  validate?: (data: T) => boolean;
}

export async function cachedFetch<T>(
  key: string,
  ttl: TTLResolver<T>,
  fetcher: () => Promise<T>,
  optionsOrNegativeTtl: number | CachedFetchOptions<T> = TTL.NEGATIVE_CACHE
): Promise<T> {
  const options: CachedFetchOptions<T> =
    typeof optionsOrNegativeTtl === 'number'
      ? { negativeTtl: optionsOrNegativeTtl }
      : optionsOrNegativeTtl;
  const negativeTtl = options.negativeTtl ?? TTL.NEGATIVE_CACHE;
  const validator = options.validate;

  const cached = await cache.get<T | NegativeCacheSentinel>(key);
  if (cached !== null && cached !== undefined) {
    if (isNegativeCacheSentinel(cached)) {
      console.log(`[Cache NEGATIVE HIT] ${key}`);
      return null as T;
    }
    if (validator && !validator(cached as T)) {
      console.log(`[Cache INVALID HIT] ${key} failed validation, re-fetching...`);
      // Background work replaces it only when the new value is there
      if (!isBackground()) await cache.del(key).catch(() => {});
    } else {
      console.log(`[Cache HIT] ${key}`);
      return cached as T;
    }
  }

  console.log(`[Cache MISS] ${key}`);

  const flight = inFlightKey(key);
  const existing = inFlight.get(flight);
  if (existing) {
    console.log(`[Cache] Deduplicating in-flight request for key: ${key}`);
    return existing as Promise<T>;
  }

  const store = guardWrite(key);
  const promise = fetcher()
    .then(async (fresh) => {
      if (fresh !== null && fresh !== undefined) {
        if (validator && !validator(fresh)) {
          console.warn(`[Cache] Fresh data for ${key} failed integrity validation, skipping cache storage.`);
          inFlight.delete(flight);
          return fresh;
        }

        const computedTtl = typeof ttl === 'function' ? await ttl(fresh) : ttl;
        await store(() => cache.set(key, fresh, computedTtl));
      } else if (negativeTtl > 0) {
        const sentinel: NegativeCacheSentinel = { __negativeCache: true };
        await store(() => cache.set(key, sentinel, negativeTtl));
      }
      inFlight.delete(flight);
      return fresh;
    })
    .catch((err: unknown) => {
      inFlight.delete(flight);
      throw err;
    });

  inFlight.set(flight, promise);
  return promise;
}
