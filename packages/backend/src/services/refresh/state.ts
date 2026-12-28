import { createHash } from 'node:crypto';
import { CACHE_TTL } from '../../constants/cache';
import { spentBackgroundRequests } from '../background';
import { cache } from '../cache';

export interface DetailsState {
  laps: boolean;
  pitStops: boolean;
  openF1: boolean;
  checkedAt: number;
  /** Hash of the race results that the laps were built from. */
  lapsResults?: string;
  /** Failed attempts in a row. */
  failures?: number;
  /** Set from the second failure on, because a single one is often short. */
  failedAt?: number;
}

/** Profiles are named `driver:${id}` or `team:${id}`. */
export interface ProfilesState {
  standings: string;
  done: string[];
  isComplete?: boolean;
  /** Could not be loaded, the longest waiting first. */
  failed?: string[];
  /** Set when only failed ones are left. */
  retryAt?: number;
}

export interface CoreFailures {
  /** In a row. */
  failures: number;
  failedAt: number;
  /** Hashes of the changes that the failed attempts were about, by session, and of the standings. */
  seen: Record<string, string>;
}

/** Wait before something that failed is loaded again, because each attempt can cost many requests. */
export const RETRY_MS = 3_600_000;

/** What the refresh has already seen and done. Kept in the cache so that a restart loses nothing. */
export interface RefreshState {
  standings?: string; // hash
  sessions: Record<string, { hash?: string; checkedAt: number }>; // key `${season}:${round}:${session}`
  details: Record<string, DetailsState>; // key `${season}:${round}`
  profiles?: ProfilesState;
  /** Set while the core stage fails. */
  core?: CoreFailures;
  dailyAt?: number;
  /** Pages opened after the last deploy of the site. `next` is the place in the list of `warmingPaths`. */
  warming?: { version: string; next: number; isComplete?: boolean };
  /** Times of the Jolpica requests of the last hour, set with every save and after every run that sent some. A restart must not give a new budget. */
  spentAt?: number[];
}

const STATE_KEY = 'f1:refresh:state:v1';

export async function loadState(): Promise<RefreshState> {
  return (await cache.get<RefreshState>(STATE_KEY)) ?? { sessions: {}, details: {} };
}

export async function saveState({ spentAt: _, ...state }: RefreshState): Promise<void> {
  const spentAt = spentBackgroundRequests();
  await cache.set(STATE_KEY, { ...state, ...(spentAt.length > 0 && { spentAt }) }, CACHE_TTL.THIRTY_DAYS);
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
