import { Router, Request, Response } from 'express';
import { fallbackForVisitors } from '../services/background';
import { cache, type SwrOptions, type SwrResult } from '../services/cache';
import type { DriverStanding, ConstructorStanding } from '../types/f1';
import {
  getDriverStandings,
  getConstructorStandings,
  getDriverChampionshipStatus,
  getConstructorChampionshipStatus,
  type ChampionshipClinchStatus,
} from '../services/jolpica';
import { CACHE_TTL } from '../constants';
import { getCurrentSeason, resolveCurrentSeason, isRaceWeekend } from '../utils/season';
import { setCacheHeaders, isStrict, sendIncomplete } from '../utils/http';
import { parseRound } from '../utils/validation';

const router: Router = Router();

const EMPTY_STANDINGS_TTL = CACHE_TTL.FIVE_MINUTES;

export interface EnrichedDriverStandingsResponse {
  season: string;
  round?: string;
  standings: DriverStanding[];
  championship: ChampionshipClinchStatus | null;
}

export interface EnrichedConstructorStandingsResponse {
  season: string;
  round?: string;
  standings: ConstructorStanding[];
  championship: ChampionshipClinchStatus | null;
}

type EnrichedStandings = EnrichedDriverStandingsResponse | EnrichedConstructorStandingsResponse;

/** The title is checked only for the latest standings. Null there means the check failed. */
export function isTitleUnknown({ round, standings, championship }: EnrichedStandings): boolean {
  return !round && standings.length > 0 && championship === null;
}

function standingsSoftTtl(season: string, data: EnrichedStandings): number {
  if (data.standings.length === 0) return EMPTY_STANDINGS_TTL;
  if (isTitleUnknown(data)) return CACHE_TTL.ONE_MINUTE;
  if (season !== getCurrentSeason()) return CACHE_TTL.ONE_DAY;
  return isRaceWeekend() ? CACHE_TTL.ONE_MINUTE : CACHE_TTL.FIVE_MINUTES;
}

/** Shared by the routes and the background refresher, which write the same keys. */
export function standingsCacheOptions(season: string): SwrOptions<EnrichedStandings> {
  return {
    softTtlSeconds: (data) => standingsSoftTtl(season, data),
    hardTtlSeconds: (data) => {
      if (data.standings.length === 0) return CACHE_TTL.TEN_MINUTES;
      return season === getCurrentSeason() ? CACHE_TTL.ONE_DAY : CACHE_TTL.ONE_WEEK;
    },
    // Stored standings without a title status would hide the champion for up to a day
    shouldCache: (data) => !isTitleUnknown(data),
  };
}

/**
 * Reusable fetcher for driver standings enriched with mathematical championship clinch detection.
 */
export async function getEnrichedDriverStandings(
  season: string,
  round?: string
): Promise<EnrichedDriverStandingsResponse> {
  const standings = await getDriverStandings(season, round);
  let championshipStatus: ChampionshipClinchStatus | null = null;
  if (!round && standings.length > 0) {
    championshipStatus = await getDriverChampionshipStatus(season).catch(fallbackForVisitors(null));
    if (championshipStatus?.isClinched && championshipStatus.championId) {
      const leader = standings.find((s) => s.Driver.driverId === championshipStatus?.championId);
      if (leader) {
        (leader as DriverStanding & { isClinchedChampion?: boolean }).isClinchedChampion = true;
      }
    }
  }
  return { season, round, standings, championship: championshipStatus };
}

/**
 * Reusable fetcher for constructor standings enriched with mathematical championship clinch detection.
 */
export async function getEnrichedConstructorStandings(
  season: string,
  round?: string
): Promise<EnrichedConstructorStandingsResponse> {
  const standings = await getConstructorStandings(season, round);
  let championshipStatus: ChampionshipClinchStatus | null = null;
  if (!round && standings.length > 0) {
    championshipStatus = await getConstructorChampionshipStatus(season).catch(fallbackForVisitors(null));
    if (championshipStatus?.isClinched && championshipStatus.championId) {
      const leader = standings.find((s) => s.Constructor.constructorId === championshipStatus?.championId);
      if (leader) {
        (leader as ConstructorStanding & { isClinchedChampion?: boolean }).isClinchedChampion = true;
      }
    }
  }
  return { season, round, standings, championship: championshipStatus };
}

/** Loads through the copies that the route serves. */
export function readDriverStandings(
  season: string,
  round?: string
): Promise<SwrResult<EnrichedDriverStandingsResponse>> {
  return cache.swr(
    `f1:swr:standings:drivers:${season}:${round ?? 'latest'}`,
    () => getEnrichedDriverStandings(season, round),
    standingsCacheOptions(season)
  );
}

/** Loads through the copies that the route serves. */
export function readConstructorStandings(
  season: string,
  round?: string
): Promise<SwrResult<EnrichedConstructorStandingsResponse>> {
  return cache.swr(
    `f1:swr:standings:constructors:${season}:${round ?? 'latest'}`,
    () => getEnrichedConstructorStandings(season, round),
    standingsCacheOptions(season)
  );
}

/**
 * GET /api/standings/drivers?season=2025
 * Returns the drivers championship standings for a given season.
 * Defaults to the current year if no season is provided.
 */
router.get('/drivers', async (req: Request, res: Response) => {
  try {
    const season = resolveCurrentSeason(req.query['season'] as string | undefined);

    const roundResult = parseRound(req.query['round']);
    if (!roundResult.isValid) {
      res.status(400).json({ error: 'Invalid round parameter. Must be a positive integer.' });
      return;
    }

    const result = await readDriverStandings(season, roundResult.value);

    if (isStrict(req) && isTitleUnknown(result.data)) {
      sendIncomplete(res);
      return;
    }

    res.setHeader('X-Cache-Status', result.status);
    setCacheHeaders(res, standingsSoftTtl(season, result.data));
    res.json(result.data);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/standings/constructors?season=2025&round=5
 * Returns the constructors championship standings for a given season and optional round.
 * Defaults to the current year if no season is provided.
 */
router.get('/constructors', async (req: Request, res: Response) => {
  try {
    const season = resolveCurrentSeason(req.query['season'] as string | undefined);

    const roundResult = parseRound(req.query['round']);
    if (!roundResult.isValid) {
      res.status(400).json({ error: 'Invalid round parameter. Must be a positive integer.' });
      return;
    }

    const result = await readConstructorStandings(season, roundResult.value);

    if (isStrict(req) && isTitleUnknown(result.data)) {
      sendIncomplete(res);
      return;
    }

    res.setHeader('X-Cache-Status', result.status);
    setCacheHeaders(res, standingsSoftTtl(season, result.data));
    res.json(result.data);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

export default router;
