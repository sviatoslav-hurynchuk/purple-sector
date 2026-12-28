/**
 * Formula 1 historical domain constants and era boundaries.
 */
export const F1_HISTORICAL_BOUNDS = {
  /** The first Formula 1 World Championship season (1950) */
  FIRST_SEASON: 1950,
  /** First season with digital lap-by-lap timing archive (1996) */
  LAPS_FIRST_SEASON: 1996,
  /** First season with digital pit stop timing data (2012) */
  PIT_STOPS_FIRST_SEASON: 2012,
  /** First season supported by OpenF1 telemetry and team radio (2023) */
  OPENF1_FIRST_SEASON: 2023,
} as const;

/**
 * Jolpica Ergast API queue and rate limiting parameters.
 */
export const JOLPICA_LIMITS = {
  /** Maximum concurrent in-flight HTTP requests to Jolpica */
  MAX_CONCURRENCY: 2,
  /** Minimum interval in milliseconds between requests. Jolpica allows 4 per second (and 500 per hour). */
  MIN_INTERVAL_MS: 260,
  /**
   * Background requests leave at least this long after any other one, and only while fewer than the number below left
   * within the last minute, those of visitors included. The maintainer of Jolpica recommends about 20 a minute
   * (https://github.com/jolpica/jolpica-f1/discussions/453). That this is already a sliding limit is an assumption
   * from our own runs: one at exactly 20 a minute got a 429. The rest is room for visitors.
   */
  BACKGROUND_INTERVAL_MS: 4_000,
  BACKGROUND_MAX_PER_MINUTE: 15,
  /**
   * The next background request leaves after this long even if visitors fill the minute. Otherwise a run would never
   * end, and every call of the cron job would be dropped because of it.
   */
  BACKGROUND_MAX_WAIT_MS: 20_000,
  /** Visitor requests that may wait. Approximate, like the next one: a request to be repeated comes back unchecked. */
  MAX_QUEUE_CAPACITY: 200,
  /** Background requests that may wait. 50 leave within 200 seconds, and one profile or race needs at most a dozen. */
  MAX_BACKGROUND_WAITING: 50,
  /** Longest pause requested by a 429 that is waited out. During a longer one requests fail at once. */
  MAX_PAUSE_WAIT_MS: 5_000,
  /** Longest pause that is respected. The hourly limit is over by then. */
  MAX_PAUSE_MS: 3_600_000,
} as const;
