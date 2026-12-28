import { getCurrentSeason } from './client';
import { getNextRace, getRaceSchedule } from './races';
import { getConstructorStandings, getDriverStandings } from './standings';

/**
 * Loads what almost every page needs. Everything else is loaded on demand or by the refresh, so that a start stays
 * cheap. The schedule also tells when race weekends are, so it is needed even if nobody opens the calendar.
 */
export async function warmCache(): Promise<void> {
  const start = Date.now();
  const season = getCurrentSeason();
  const warn = (part: string) => (err: unknown) =>
    console.warn(`[CacheWarming] Failed ${part}:`, err instanceof Error ? err.message : err);

  await Promise.all([
    getNextRace().catch(warn('next race')),
    getRaceSchedule(season).catch(warn('schedule')),
    getDriverStandings(season).catch(warn('driver standings')),
    getConstructorStandings(season).catch(warn('constructor standings')),
  ]);
  console.log(`[CacheWarming] Finished in ${Date.now() - start}ms`);
}
