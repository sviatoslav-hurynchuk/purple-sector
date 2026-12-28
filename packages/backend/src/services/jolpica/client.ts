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
  /** How often a failed request may still be repeated. */
  retriesLeft: number;
  /** Repetitions so far. */
  attempt: number;
  timeoutMs: number;
  /** Set by the caller, because a timer of any other request can send the item. */
  background: boolean;
  /** When it entered the queue. */
  waitingSince: number;
  /** Of the background budget, also set by the caller. */
  reserve: number;
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
}

const VISITOR_QUEUE: JolpicaQueueItem[] = [];
/** Sent only while no visitor is waiting. */
const BACKGROUND_QUEUE: JolpicaQueueItem[] = [];
let activeJolpicaCount = 0;
/** One at most, so that slow answers to background requests leave a place for visitors. */
let isBackgroundActive = false;
let lastBackgroundAt = 0;
const MAX_JOLPICA_CONCURRENCY = JOLPICA_LIMITS.MAX_CONCURRENCY;
const MAX_JOLPICA_QUEUE_CAPACITY = JOLPICA_LIMITS.MAX_QUEUE_CAPACITY;
/**
 * When the last requests really left, oldest first. Planned times would let the requests after a late timer bunch
 * together. As many as background work may find within a minute: it is free again when the oldest is a minute old.
 */
let sentAt: number[] = [];
/** Wakes the queue when the next request may leave. */
let slotTimer: NodeJS.Timeout | undefined;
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
    queue.push({
      url,
      options,
      retriesLeft: retries,
      attempt: 0,
      timeoutMs,
      background,
      waitingSince: Date.now(),
      reserve: backgroundReserve(),
      resolve,
      reject,
    });
    processJolpicaQueue();
  });
}

/**
 * When the next request may leave, apart from a pause. Background work also leaves room for visitors in the minute,
 * but waits for that only for a limited time, counted from when the request was the first in its queue.
 */
function nextSlotAt({ background, waitingSince }: JolpicaQueueItem): number {
  const { MIN_INTERVAL_MS, BACKGROUND_INTERVAL_MS, BACKGROUND_MAX_PER_MINUTE, BACKGROUND_MAX_WAIT_MS } = JOLPICA_LIMITS;
  const last = sentAt.at(-1) ?? 0;
  const soonest = last + MIN_INTERVAL_MS;
  if (!background) return soonest;
  const minuteIsFreeAt = sentAt.length < BACKGROUND_MAX_PER_MINUTE ? 0 : sentAt[0] + 60_000;
  const firstSince = Math.max(waitingSince, lastBackgroundAt);
  const latest = Math.max(firstSince + BACKGROUND_MAX_WAIT_MS, lastBackgroundAt + BACKGROUND_INTERVAL_MS, soonest);
  return Math.min(Math.max(last + BACKGROUND_INTERVAL_MS, minuteIsFreeAt), latest);
}

/** The queue whose turn it is. Background requests that would be refused are answered here, without a time slot. */
function nextQueue(): JolpicaQueueItem[] | undefined {
  if (VISITOR_QUEUE.length > 0) return VISITOR_QUEUE;
  while (BACKGROUND_QUEUE.length > 0) {
    const refusal = backgroundRefusal(BACKGROUND_QUEUE[0].reserve);
    if (!refusal) return BACKGROUND_QUEUE;
    BACKGROUND_QUEUE.shift()!.reject(refusal);
  }
  return undefined;
}

/**
 * Sends the next request, or sets a timer for the time when it may leave. A request stays in its queue until then, so
 * a visitor who comes in the meantime goes first. Runs again after every change of the queues.
 */
function processJolpicaQueue(): void {
  clearTimeout(slotTimer);
  // The clock of the computer can be set back. Otherwise every arriving request would start the wait again.
  const now = Date.now();
  sentAt = sentAt.map((time) => Math.min(time, now));
  lastBackgroundAt = Math.min(lastBackgroundAt, now);
  const pauseMs = jolpicaPausedUntil - now;
  if (pauseMs > JOLPICA_LIMITS.MAX_PAUSE_WAIT_MS) {
    for (const { url, reject } of VISITOR_QUEUE.splice(0)) {
      reject(new Error(`Jolpica API error: 429, paused for ${Math.ceil(pauseMs / 1000)}s — ${url}`));
    }
  }
  if (activeJolpicaCount >= MAX_JOLPICA_CONCURRENCY) return;
  const queue = nextQueue();
  if (!queue) return;
  const next = queue[0];
  if (next.background && isBackgroundActive) return;

  next.waitingSince = Math.min(next.waitingSince, now);
  const waitMs = Math.max(pauseMs, nextSlotAt(next) - now);
  if (waitMs > 0) {
    slotTimer = setTimeout(processJolpicaQueue, waitMs);
    return;
  }
  void sendJolpicaRequest(queue.shift()!);
  processJolpicaQueue();
}

/** Puts a failed request back to the front of its queue, so that a repetition keeps the pace like any other request. */
function repeatJolpicaRequest(item: JolpicaQueueItem, afterMs: number): void {
  item.retriesLeft--;
  item.attempt++;
  setTimeout(() => {
    item.waitingSince = Date.now();
    (item.background ? BACKGROUND_QUEUE : VISITOR_QUEUE).unshift(item);
    processJolpicaQueue();
  }, afterMs);
}

/** Everything up to the fetch has to stay synchronous, so that the noted time is the real one. */
async function sendJolpicaRequest(item: JolpicaQueueItem): Promise<void> {
  activeJolpicaCount++;
  if (item.background) {
    isBackgroundActive = true;
    lastBackgroundAt = Date.now();
  }
  sentAt = [...sentAt, Date.now()].slice(-JOLPICA_LIMITS.BACKGROUND_MAX_PER_MINUTE);
  const backoff = 700 * Math.pow(1.5, item.attempt);
  try {
    if (item.background) spendBackgroundRequest(item.reserve);
    const res = await fetch(item.url, { ...item.options, signal: AbortSignal.timeout(item.timeoutMs) });
    const paused = res.status === 429 && pauseJolpica(res);
    if (res.status === 429) {
      pauseBackground(Number(res.headers.get('retry-after')));
      if (item.background) {
        await res.body?.cancel().catch(() => {});
        item.reject(new BackgroundPausedError(`Jolpica API error: 429 — ${item.url}`));
        return;
      }
    }
    if ((res.status === 429 || res.status >= 500) && item.retriesLeft > 0) {
      await res.body?.cancel().catch(() => {});
      // The queue itself waits for the end of a pause
      const waitMs = paused ? 0 : backoff + Math.random() * 200;
      if (!paused) console.warn(`[Jolpica] HTTP ${res.status} for ${item.url}. Retrying in ${Math.round(waitMs)}ms...`);
      repeatJolpicaRequest(item, waitMs);
      return;
    }
    item.resolve(res);
  } catch (err) {
    if (item.retriesLeft > 0 && !(err instanceof BackgroundPausedError)) {
      console.warn(`[Jolpica] Network error for ${item.url}. Retrying in ${Math.round(backoff)}ms...`);
      repeatJolpicaRequest(item, backoff);
    } else {
      item.reject(err);
    }
  } finally {
    activeJolpicaCount--;
    if (item.background) isBackgroundActive = false;
    processJolpicaQueue();
  }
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
