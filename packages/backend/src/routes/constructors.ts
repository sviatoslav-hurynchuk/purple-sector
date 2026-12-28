import { Router, Request, Response } from 'express';
import { getSeasonConstructors, getConstructorProfile, normalizeConstructorId, currentProfiles } from '../services/jolpica';
import { CACHE_TTL, F1_HISTORICAL_BOUNDS } from '../constants';
import { getCurrentSeason, resolveCurrentSeason, getMaxSupportedSeason, getStandingsTTL, isRaceWeekend } from '../utils/season';
import { setCacheHeaders, isStrict, sendIncomplete } from '../utils/http';
import { isValidSeason, isValidId } from '../utils/validation';

const router: Router = Router();

/**
 * GET /api/constructors?season=YYYY
 * Returns constructors list for a given season (defaults to current season).
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    const currentSeason = getCurrentSeason();
    const seasonQuery = req.query['season'];
    const season = resolveCurrentSeason(typeof seasonQuery === 'string' ? seasonQuery : undefined);

    if (!isValidSeason(season)) {
      res.status(400).json({
        error: `Invalid season parameter. Must be a 4-digit year between ${F1_HISTORICAL_BOUNDS.FIRST_SEASON} and ${getMaxSupportedSeason()}.`,
      });
      return;
    }

    const constructors = await getSeasonConstructors(season);
    const maxAge =
      season === currentSeason
        ? isRaceWeekend()
          ? CACHE_TTL.FIVE_MINUTES
          : CACHE_TTL.ONE_HOUR
        : CACHE_TTL.ONE_DAY;
    setCacheHeaders(res, maxAge);
    res.json({ season, constructors });
  } catch (err) {
    console.error('[constructors] season listing failed:', err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Failed to load constructors.' });
  }
});

/**
 * GET /api/constructors/:constructorId/current
 * Tells whether the profile belongs to the current season.
 */
router.get('/:constructorId/current', async (req: Request, res: Response) => {
  try {
    const { constructorId } = req.params;
    if (!isValidId(constructorId)) {
      res.status(400).json({ error: 'Invalid constructorId parameter. Must be an alphanumeric identifier.' });
      return;
    }

    const { teams } = await currentProfiles();
    // The standings change most often of all the lists behind this answer
    setCacheHeaders(res, getStandingsTTL());
    res.json({ isCurrent: teams.includes(normalizeConstructorId(constructorId)) });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/constructors/:constructorId
 * Returns full constructor profile including statistics, current lineup, and all-time driver roster.
 */
router.get('/:constructorId', async (req: Request, res: Response) => {
  try {
    const { constructorId } = req.params;
    if (!isValidId(constructorId)) {
      res.status(400).json({ error: 'Invalid constructorId parameter. Must be an alphanumeric identifier.' });
      return;
    }

    const profile = await getConstructorProfile(constructorId);

    if (!profile) {
      res.status(404).json({ error: `Constructor not found: ${constructorId}` });
      return;
    }

    if (profile.isIncomplete && isStrict(req)) {
      sendIncomplete(res);
      return;
    }

    setCacheHeaders(res, profile.isIncomplete ? CACHE_TTL.ONE_MINUTE : CACHE_TTL.FIVE_MINUTES);
    res.json(profile);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

export default router;
