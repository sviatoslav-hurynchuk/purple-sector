import { AsyncLocalStorage } from 'node:async_hooks';
import { CACHE_TTL, JOLPICA_LIMITS } from '../constants';

/** Jolpica allows 500 an hour. The rest is left to visitors. */
export const BACKGROUND_REQUESTS_PER_HOUR = 200;

const WINDOW_MS = CACHE_TTL.ONE_HOUR * 1000;

/** The work is not broken: it has to continue in a later run. */
export class BackgroundPausedError extends Error {
  constructor(message = 'Background work is paused.') {
    super(message);
    this.name = 'BackgroundPausedError';
  }
}

interface BackgroundContext {
  freshSince?: number;
  /** Requests of the hourly budget that this work leaves to more urgent work. */
  reserve?: number;
}

const context = new AsyncLocalStorage<BackgroundContext>();

/**
 * Runs work under the background budget. With fresh, cached values older than the start of the call are not used.
 * A nested call without fresh keeps the freshness of the outer one, and in the same way the reserve.
 * Fresh runs must not overlap: of two, the older one wins, because what it stores looks newer to the write guard.
 */
export function runInBackground<T>(
  work: () => Promise<T>,
  options: { fresh?: boolean; reserve?: number } = {}
): Promise<T> {
  const { fresh, reserve = backgroundReserve() } = options;
  return context.run({ freshSince: fresh ? Date.now() : freshSince(), reserve }, work);
}

export function freshSince(): number | undefined {
  return context.getStore()?.freshSince;
}

export function backgroundReserve(): number {
  return context.getStore()?.reserve ?? 0;
}

export function isBackground(): boolean {
  return context.getStore() !== undefined;
}

/** Runs a read inside a fresh context that accepts older cached values too. */
export function allowOlderValues<T>(read: () => Promise<T>): Promise<T> {
  return isBackground() ? context.run({ reserve: backgroundReserve() }, read) : read();
}

// ── Keeping visitors and background work apart ───────────────────────────────

/**
 * Key for maps of running requests. A visitor must not wait for a background request, which can be refused,
 * and a fresh read must not take the answer of a request that began before it. Work without a reserve must not wait
 * for a request that its reserve refuses.
 */
export function inFlightKey(key: string): string {
  return isBackground() ? `background:${freshSince() ?? ''}:${backgroundReserve()}:${key}` : key;
}

/**
 * For `.catch()`: visitors get the fallback when a part fails to load. Background work fails instead,
 * so that it never stores incomplete data.
 */
export function fallbackForVisitors<T>(fallback: T): (err: unknown) => T {
  return (err) => {
    if (isBackground()) throw err;
    return fallback;
  };
}

/**
 * Promise.all for parts of one value. Visitors get the first error at once. Background work waits for the other
 * parts first, so that nothing of a failed run is still loading or writing when the next one starts.
 */
export async function allParts<T extends readonly unknown[] | []>(
  parts: T
): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }> {
  if (isBackground()) await Promise.allSettled(parts);
  return Promise.all(parts);
}

let freshWrites = 0;
/** Number of the last fresh write of each key. Holds only keys that fresh runs renew, so it stays small. */
const lastFreshWrite = new Map<string, number>();

/** Writes that have begun and not ended, by key. */
const pendingWrites = new Map<string, Set<Promise<void>>>();

/**
 * Call it before loading a value and store the value through the returned function. The write is skipped when
 * a fresh run has stored the key in the meantime, because the answer loaded here can be older. A fresh write
 * waits for the writes already on their way to Redis, which could otherwise arrive after it.
 */
export function guardWrite(key: string): (write: () => Promise<void>) => Promise<void> {
  const writesAtStart = freshWrites;
  return async (write) => {
    if ((lastFreshWrite.get(key) ?? 0) > writesAtStart) return;
    // No await between the check above and the registration below, or a write could slip in unseen
    const pending = pendingWrites.get(key) ?? new Set();
    let current: Promise<void>;
    if (freshSince() === undefined) {
      current = write();
    } else {
      lastFreshWrite.set(key, ++freshWrites);
      current = Promise.allSettled([...pending])
        .then(write)
        // Again at the end, also of a failed write: visitors who began in the meantime may hold older data
        .finally(() => lastFreshWrite.set(key, ++freshWrites));
    }
    pendingWrites.set(key, pending.add(current));
    try {
      await current;
    } finally {
      pending.delete(current);
      if (pending.size === 0) pendingWrites.delete(key);
    }
  };
}

// ── Budget ───────────────────────────────────────────────────────────────────

let spentAt: number[] = [];
let isBudgetTakenOver = false;
let requestCount = 0;
let pausedUntil = 0;

/** The reason why background work may send nothing at the moment, if there is one. The reserve counts as used. */
export function backgroundRefusal(reserve = 0): BackgroundPausedError | undefined {
  const now = Date.now();
  if (now < pausedUntil) {
    return new BackgroundPausedError(`Background work is paused for ${Math.ceil((pausedUntil - now) / 1000)}s.`);
  }
  spentAt = spentAt.filter((time) => time > now - WINDOW_MS);
  const allowed = BACKGROUND_REQUESTS_PER_HOUR - reserve;
  if (spentAt.length >= allowed) {
    return new BackgroundPausedError(`Background work has used its ${allowed} requests of this hour.`);
  }
  return undefined;
}

/** Counts one request sent to Jolpica. Throws BackgroundPausedError when the budget is used up or background work is paused. */
export function spendBackgroundRequest(reserve = 0): void {
  const refusal = backgroundRefusal(reserve);
  if (refusal) throw refusal;
  spentAt.push(Date.now());
  requestCount++;
}

/** When the requests of this hour were sent, to be stored for the time after a restart. */
export function spentBackgroundRequests(): number[] {
  return spentAt.filter((time) => time > Date.now() - WINDOW_MS);
}

/**
 * Counts the requests that the process before this one has sent. Only the first call does something. The stored value
 * comes from outside, and an unreadable one must not stop every run.
 */
export function takeOverBackgroundRequests(stored: unknown): void {
  if (isBudgetTakenOver) return;
  isBudgetTakenOver = true;
  const now = Date.now();
  const times = Array.isArray(stored) ? stored.filter((time): time is number => Number.isFinite(time)) : [];
  spentAt = [...times.map((time) => Math.min(time, now)), ...spentAt];
}

/** Requests that background work may still send, for work that has to leave some to more urgent work. */
export function backgroundRequestsLeft(): number {
  return backgroundRefusal() ? 0 : BACKGROUND_REQUESTS_PER_HOUR - spentAt.length;
}

/** Jolpica requests sent by background work since the start of the process, retries included. */
export function backgroundRequestCount(): number {
  return requestCount;
}

/** Stops background work for 5 minutes, or longer if Jolpica asks for it. */
export function pauseBackground(seconds = 0): void {
  const asked = seconds > 0 ? Math.min(seconds * 1000, JOLPICA_LIMITS.MAX_PAUSE_MS) : 0;
  pausedUntil = Math.max(pausedUntil, Date.now() + Math.max(asked, CACHE_TTL.FIVE_MINUTES * 1000));
}

/** For tests. A restart also lets the next run take over what is stored. */
export function resetBackgroundBudget({ isRestart = false } = {}): void {
  spentAt = [];
  pausedUntil = 0;
  isBudgetTakenOver = !isRestart;
}
