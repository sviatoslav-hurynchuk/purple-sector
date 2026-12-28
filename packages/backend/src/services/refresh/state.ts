import { createHash } from 'node:crypto';
import { CACHE_TTL } from '../../constants/cache';
import { cache } from '../cache';

/** What the refresh has already seen and done. Kept in the cache so that a restart loses nothing. */
export interface RefreshState {
  standings?: string; // hash
  sessions: Record<string, { hash?: string; checkedAt: number }>; // key `${season}:${round}:${session}`
  details: Record<string, { laps: boolean; pitStops: boolean; openF1: boolean; checkedAt: number }>; // `${season}:${round}`
  profiles?: { standings: string; done: string[] };
  dailyAt?: number;
  warming?: { version: string; next: number };
}

const STATE_KEY = 'f1:refresh:state:v1';

export async function loadState(): Promise<RefreshState> {
  return (await cache.get<RefreshState>(STATE_KEY)) ?? { sessions: {}, details: {} };
}

export async function saveState(state: RefreshState): Promise<void> {
  await cache.set(STATE_KEY, state, CACHE_TTL.THIRTY_DAYS);
}

/** Object keys are sorted, because the same data must not look changed when only their order is. */
export function contentHash(value: unknown): string {
  const json = JSON.stringify(value, (_key, part: unknown) =>
    part && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part
  );
  return createHash('sha256').update(json ?? 'undefined').digest('hex');
}
