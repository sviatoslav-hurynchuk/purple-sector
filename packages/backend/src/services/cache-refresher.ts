import { cache } from './cache';
import { CACHE_TTL, CACHE_LOCK } from '../constants';
import { getCurrentSeason, isRaceWeekend } from '../utils/season';
import { getNextRace, getRaceSchedule } from './jolpica/races';
import { getEnrichedDriverStandings, getEnrichedConstructorStandings } from '../routes/standings';
import { enrichRaceWithScheduleOverrides } from './schedule-detector';

/**
 * At 120s a race weekend costs about 7,300 Redis commands a day (counted in redis-cache.test.ts),
 * which leaves most of the 500k monthly free tier for visitors.
 */
const RACE_WEEKEND_INTERVAL_MS = 120_000;
const MIDWEEK_INTERVAL_MS = 180_000;

/**
 * Autonomous Background Cache Refresher Service.
 *
 * Implements proactive cache warming and background revalidation inspired by
 * high-throughput distributed architectures. Continuously keeps high-frequency
 * API routes fresh in Redis/Memory before users ever request them, eliminating
 * cold-start latency (0ms latency for end users) and protecting OpenF1 / Jolpica
 * from thundering herd spikes.
 *
 * Only small payloads belong here. Full race telemetry is megabytes of JSON per round and is
 * cached on demand instead, because every read and write counts towards the Redis quota.
 */
class CacheRefresherService {
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private isRefreshing = false;

  /**
   * Starts the background refresher loop.
   */
  public start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    console.log('[CacheRefresher] Autonomous background cache refresher started.');

    // Initial warm-up tick delayed by 5 seconds to let server finish initial startup
    this.timer = setTimeout(() => {
      void this.tick();
    }, 5000);
  }

  /**
   * Stops the background refresher cleanly (e.g. on SIGTERM/SIGINT).
   */
  public stop(): void {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    console.log('[CacheRefresher] Autonomous background cache refresher stopped.');
  }

  /**
   * Execution cycle of the refresher.
   */
  private async tick(): Promise<void> {
    if (!this.isRunning) return;

    try {
      await this.refreshHotKeys();
    } catch (err) {
      console.warn(
        '[CacheRefresher] Error during proactive cache refresh:',
        err instanceof Error ? err.message : err
      );
    } finally {
      if (this.isRunning) {
        const intervalMs = isRaceWeekend() ? RACE_WEEKEND_INTERVAL_MS : MIDWEEK_INTERVAL_MS;
        this.timer = setTimeout(() => {
          void this.tick();
        }, intervalMs);
      }
    }
  }

  /**
   * Proactively warms hot keys using SWR with isolated failure zones.
   */
  private async refreshHotKeys(): Promise<void> {
    if (this.isRefreshing) return;

    // Acquire distributed lock to ensure only one instance refreshes across clustered workers
    const lockToken = await cache.acquireLock('service:cache-refresher:lock', CACHE_LOCK.REFRESHER_LOCK_TTL_SECONDS);
    if (!lockToken) {
      return;
    }

    this.isRefreshing = true;
    const currentSeason = getCurrentSeason();

    try {
      // 1. Proactively warm Next Race & dynamic schedule overrides (bypassing inner cache during revalidation)
      try {
        await cache.swr(
          'f1:swr:races:next',
          async () => {
            const race = await getNextRace(true);
            if (!race) return null;
            return enrichRaceWithScheduleOverrides(race);
          },
          {
            softTtlSeconds: isRaceWeekend() ? CACHE_TTL.TWENTY_SECONDS : CACHE_TTL.ONE_MINUTE,
            hardTtlSeconds: CACHE_TTL.TWELVE_HOURS,
            retireOnNull: true,
          }
        );
      } catch (err) {
        console.warn(
          '[CacheRefresher] Failed warming next race:',
          err instanceof Error ? err.message : err
        );
      }

      // 2. Proactively warm Drivers Championship Standings (reusing enriched route fetcher with clinch detection)
      try {
        await cache.swr(
          `f1:swr:standings:drivers:${currentSeason}:latest`,
          () => getEnrichedDriverStandings(currentSeason),
          {
            softTtlSeconds: (data) =>
              data.standings.length > 0
                ? isRaceWeekend()
                  ? CACHE_TTL.ONE_MINUTE
                  : CACHE_TTL.FIVE_MINUTES
                : CACHE_TTL.FIVE_MINUTES,
            hardTtlSeconds: (data) =>
              data.standings.length > 0 ? CACHE_TTL.ONE_DAY : CACHE_TTL.TEN_MINUTES,
          }
        );
      } catch (err) {
        console.warn(
          '[CacheRefresher] Failed warming driver standings:',
          err instanceof Error ? err.message : err
        );
      }

      // 3. Proactively warm Constructors Championship Standings (reusing enriched route fetcher with clinch detection)
      try {
        await cache.swr(
          `f1:swr:standings:constructors:${currentSeason}:latest`,
          () => getEnrichedConstructorStandings(currentSeason),
          {
            softTtlSeconds: (data) =>
              data.standings.length > 0
                ? isRaceWeekend()
                  ? CACHE_TTL.ONE_MINUTE
                  : CACHE_TTL.FIVE_MINUTES
                : CACHE_TTL.FIVE_MINUTES,
            hardTtlSeconds: (data) =>
              data.standings.length > 0 ? CACHE_TTL.ONE_DAY : CACHE_TTL.TEN_MINUTES,
          }
        );
      } catch (err) {
        console.warn(
          '[CacheRefresher] Failed warming constructor standings:',
          err instanceof Error ? err.message : err
        );
      }

      // 4. Proactively warm Current Season Full Schedule
      try {
        await cache.swr(
          `f1:swr:races:schedule:${currentSeason}`,
          () => getRaceSchedule(currentSeason),
          { softTtlSeconds: CACHE_TTL.SIX_HOURS, hardTtlSeconds: CACHE_TTL.ONE_DAY }
        );
      } catch (err) {
        console.warn(
          '[CacheRefresher] Failed warming season schedule:',
          err instanceof Error ? err.message : err
        );
      }
    } finally {
      this.isRefreshing = false;
      await cache.releaseLock('service:cache-refresher:lock', lockToken).catch(() => {});
    }
  }
}

export const cacheRefresher = new CacheRefresherService();

export function startCacheRefresher(): void {
  cacheRefresher.start();
}

export function stopCacheRefresher(): void {
  cacheRefresher.stop();
}
