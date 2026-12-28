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
  /** Maximum backlog queue capacity before rejecting excess calls */
  MAX_QUEUE_CAPACITY: 200,
  /** Background requests that may wait. 50 leave within 13 seconds, and one profile or race needs at most a dozen. */
  MAX_BACKGROUND_WAITING: 50,
  /** Longest pause requested by a 429 that is waited out. During a longer one requests fail at once. */
  MAX_PAUSE_WAIT_MS: 5_000,
  /** Longest pause that is respected. The hourly limit is over by then. */
  MAX_PAUSE_MS: 3_600_000,
} as const;
