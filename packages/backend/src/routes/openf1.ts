import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { Router, Request, Response } from 'express';
import { cache } from '../services/cache';
import {
  getRaceSessionData,
  getRaceHighlights,
  canRaceDataGrow,
  getOpenF1Sessions,
  getOpenF1Drivers,
  getOpenF1Stints,
  getOpenF1Weather,
  getOpenF1RaceControlEvents,
  resolveSessionKey,
} from '../services/openf1';
import { getAudioTranscript } from '../services/transcription';
import { CACHE_TTL, F1_HISTORICAL_BOUNDS, parseTeamRadioUrl } from '../constants';
import { setCacheHeaders, isStrict, sendIncomplete } from '../utils/http';
import { getMaxSupportedSeason } from '../utils/season';
import { isValidSeason, parseRound, parseSessionKey } from '../utils/validation';

const router: Router = Router();

/**
 * Loads the full race dataset through the copy that the route serves. Loader and options belong together:
 * whether the answer may be stored is known only after this very load.
 */
export function readRaceSession(season: string, round: string) {
  let mayGrow = false;
  return cache.swr(
    `f1:swr:openf1:race:v2:${season}:${round}`,
    async () => {
      const data = await getRaceSessionData(season, round);
      mayGrow = await canRaceDataGrow(season, round, data);
      return data;
    },
    {
      // Only completed races are stored, so there is nothing to gain from rewriting megabytes every minute
      softTtlSeconds: CACHE_TTL.SIX_HOURS,
      hardTtlSeconds: CACHE_TTL.ONE_DAY,
      // While parts can still appear, only the copy of getRaceSessionData is used, which lives five minutes.
      shouldCache: (data) => Boolean(data?.isComplete) && !mayGrow,
    }
  );
}

/** Answers a malformed season or round with 400 and returns false. */
function isValidAddress(res: Response, season: string, round?: string): boolean {
  if (!isValidSeason(season)) {
    res.status(400).json({
      error: `Invalid season: ${season}. Season must be a 4-digit year between ${F1_HISTORICAL_BOUNDS.FIRST_SEASON} and ${getMaxSupportedSeason()}.`,
    });
    return false;
  }
  if (!parseRound(round).isValid) {
    res.status(400).json({ error: 'Invalid round parameter. Must be a positive integer.' });
    return false;
  }
  return true;
}

/** Time for the CDN to start answering. The download itself takes as long as the listener's connection needs. */
const AUDIO_PROXY_TIMEOUT_MS = 10_000;

/**
 * GET /api/openf1/race/:season/:round
 * (Also available as GET /api/openf1/session/:season/:round)
 * Returns complete race session dataset (tyre stints, race control messages,
 * weather snapshots, detailed lap splits, pit stops, and team radio clips)
 * for a completed Grand Prix (2023+).
 * With ?strict=1 a race without results, or a recent one without laps, is answered with 503.
 * Missing radio alone is accepted, because some races have little of it.
 */
const handleRaceSession = async (req: Request, res: Response): Promise<void> => {
  try {
    const { season, round } = req.params;
    if (!isValidAddress(res, season, round)) return;

    if (Number(season) < F1_HISTORICAL_BOUNDS.OPENF1_FIRST_SEASON) {
      res.status(404).json({
        error: `OpenF1 telemetry is only available for ${F1_HISTORICAL_BOUNDS.OPENF1_FIRST_SEASON}+ seasons (requested season: ${season}).`,
      });
      return;
    }

    const result = await readRaceSession(season, round);

    // Again, because the loader does not run for a stored or shared answer
    const mayGrow = await canRaceDataGrow(season, round, result.data);
    if (isStrict(req) && (result.data ? !result.data.isComplete || (mayGrow && result.data.laps.length === 0) : mayGrow)) {
      sendIncomplete(res);
      return;
    }

    if (!result.data) {
      res.status(404).json({
        error: `OpenF1 session data not available for season ${season}, round ${round}.`,
      });
      return;
    }

    res.setHeader('X-Cache-Status', result.status);
    const maxAge = mayGrow ? CACHE_TTL.FIVE_MINUTES : CACHE_TTL.ONE_DAY;
    setCacheHeaders(res, result.data.isComplete ? maxAge : CACHE_TTL.ONE_MINUTE);
    res.json(result.data);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
};

router.get('/race/:season/:round', handleRaceSession);
router.get('/session/:season/:round', handleRaceSession);

/**
 * GET /api/openf1/race/:season/:round/highlights
 * Returns only the radio highlights of a race (2023+), or 503 while more data is expected.
 */
router.get('/race/:season/:round/highlights', async (req: Request, res: Response) => {
  try {
    const { season, round } = req.params;
    if (!isValidAddress(res, season, round)) return;
    const data = await getRaceHighlights(season, round);

    if (!data) {
      res.status(404).json({ error: `Race highlights are not available for season ${season}, round ${round}.` });
      return;
    }
    if (!data.isComplete) {
      sendIncomplete(res);
      return;
    }

    setCacheHeaders(res, CACHE_TTL.ONE_DAY);
    res.json({ season, round, highlights: data.highlights });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/openf1/radio/transcript
 * Returns speech-to-text transcript for an official FIA team radio MP3 URL.
 */
router.get('/radio/transcript', async (req: Request, res: Response) => {
  try {
    const url = req.query.url;
    if (!url || typeof url !== 'string') {
      res.status(400).json({ error: 'Missing or invalid "url" query parameter' });
      return;
    }
    const driverNumber = req.query.driverNumber ? parseInt(String(req.query.driverNumber), 10) : undefined;
    const result = await getAudioTranscript(url, driverNumber);
    if (result.transcript) {
      setCacheHeaders(res, CACHE_TTL.THIRTY_DAYS);
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }
    res.json({ url, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/openf1/sessions/:year
 * Returns all OpenF1 sessions recorded for a given calendar year.
 */
router.get('/sessions/:year', async (req: Request, res: Response) => {
  try {
    const { year } = req.params;
    if (!isValidAddress(res, year)) return;
    const yNum = Number(year);

    if (yNum < F1_HISTORICAL_BOUNDS.OPENF1_FIRST_SEASON) {
      res.status(404).json({
        error: `OpenF1 sessions are only available from ${F1_HISTORICAL_BOUNDS.OPENF1_FIRST_SEASON} onwards.`,
      });
      return;
    }

    const isCurrent = yNum === new Date().getFullYear();
    const swrKey = `f1:swr:openf1:sessions:${yNum}`;
    const result = await cache.swr(
      swrKey,
      () => getOpenF1Sessions(yNum),
      {
        softTtlSeconds: isCurrent ? CACHE_TTL.FIVE_MINUTES : CACHE_TTL.ONE_DAY,
        hardTtlSeconds: isCurrent ? CACHE_TTL.SIX_HOURS : CACHE_TTL.ONE_WEEK,
      }
    );

    res.setHeader('X-Cache-Status', result.status);
    setCacheHeaders(res, isCurrent ? CACHE_TTL.SIX_HOURS : CACHE_TTL.ONE_DAY);
    res.json({ year: yNum, sessions: result.data });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/openf1/drivers/:sessionKey
 * Returns driver roster with telemetry tags and team colours for a specific session.
 */
router.get('/drivers/:sessionKey', async (req: Request, res: Response) => {
  try {
    const { sessionKey } = req.params;
    const sKey = parseSessionKey(sessionKey);

    if (sKey === undefined) {
      res.status(400).json({ error: `Invalid sessionKey: ${sessionKey}` });
      return;
    }

    const swrKey = `f1:swr:openf1:drivers:${sKey}`;
    const result = await cache.swr(
      swrKey,
      () => getOpenF1Drivers(sKey),
      { softTtlSeconds: CACHE_TTL.FIVE_MINUTES, hardTtlSeconds: CACHE_TTL.ONE_DAY }
    );

    res.setHeader('X-Cache-Status', result.status);
    setCacheHeaders(res, CACHE_TTL.ONE_DAY);
    res.json({ sessionKey: sKey, drivers: result.data });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/openf1/stints/:sessionKey
 * Returns tyre stint logs for a specific session.
 */
router.get('/stints/:sessionKey', async (req: Request, res: Response) => {
  try {
    const { sessionKey } = req.params;
    const sKey = parseSessionKey(sessionKey);

    if (sKey === undefined) {
      res.status(400).json({ error: `Invalid sessionKey: ${sessionKey}` });
      return;
    }

    const swrKey = `f1:swr:openf1:stints:${sKey}`;
    const result = await cache.swr(
      swrKey,
      () => getOpenF1Stints(sKey),
      { softTtlSeconds: CACHE_TTL.FIVE_MINUTES, hardTtlSeconds: CACHE_TTL.ONE_DAY }
    );

    res.setHeader('X-Cache-Status', result.status);
    setCacheHeaders(res, CACHE_TTL.ONE_DAY);
    res.json({ sessionKey: sKey, stints: result.data });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/openf1/weather/:sessionKey
 * Returns weather readings over time for a specific session.
 */
router.get('/weather/:sessionKey', async (req: Request, res: Response) => {
  try {
    const { sessionKey } = req.params;
    const sKey = parseSessionKey(sessionKey);

    if (sKey === undefined) {
      res.status(400).json({ error: `Invalid sessionKey: ${sessionKey}` });
      return;
    }

    const swrKey = `f1:swr:openf1:weather:${sKey}`;
    const result = await cache.swr(
      swrKey,
      () => getOpenF1Weather(sKey),
      { softTtlSeconds: CACHE_TTL.TWO_MINUTES, hardTtlSeconds: CACHE_TTL.ONE_DAY }
    );

    res.setHeader('X-Cache-Status', result.status);
    setCacheHeaders(res, CACHE_TTL.ONE_DAY);
    res.json({ sessionKey: sKey, weather: result.data });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/openf1/race_control/:sessionKey
 * Returns FIA Race Control broadcast logs for a specific session.
 */
router.get('/race_control/:sessionKey', async (req: Request, res: Response) => {
  try {
    const { sessionKey } = req.params;
    const sKey = parseSessionKey(sessionKey);

    if (sKey === undefined) {
      res.status(400).json({ error: `Invalid sessionKey: ${sessionKey}` });
      return;
    }

    const swrKey = `f1:swr:openf1:race_control:${sKey}`;
    const result = await cache.swr(
      swrKey,
      () => getOpenF1RaceControlEvents(sKey),
      { softTtlSeconds: CACHE_TTL.TWO_MINUTES, hardTtlSeconds: CACHE_TTL.ONE_DAY }
    );

    res.setHeader('X-Cache-Status', result.status);
    setCacheHeaders(res, CACHE_TTL.ONE_DAY);
    res.json({ sessionKey: sKey, events: result.data });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    res.status(500).json({ error: message });
  }
});

/**
 * GET /api/openf1/audio-proxy
 * Proxies and streams external Formula 1 team radio audio files with proper CORS headers.
 * Allows Web Audio API GainNode amplification (up to 200%) in frontend browsers without CORS silencing.
 */
router.get('/audio-proxy', async (req: Request, res: Response) => {
  try {
    const rawUrl = req.query.url;
    if (!rawUrl) {
      res.status(400).json({ error: 'Missing url parameter' });
      return;
    }

    const clipUrl = typeof rawUrl === 'string' ? parseTeamRadioUrl(rawUrl) : null;
    if (!clipUrl) {
      res.status(403).json({ error: 'Origin not allowed for audio proxying' });
      return;
    }

    // Stops the download when the listener leaves or the CDN does not answer
    const download = new AbortController();
    res.on('close', () => download.abort());
    const answerTimer = setTimeout(() => download.abort(), AUDIO_PROXY_TIMEOUT_MS);
    const upstream = await fetch(clipUrl, { redirect: 'manual', signal: download.signal }).finally(() =>
      clearTimeout(answerTimer)
    );
    if (!upstream.ok || !upstream.body) {
      res.status(502).json({ error: 'Failed to fetch upstream audio stream' });
      return;
    }

    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
    res.setHeader('Cache-Control', `public, max-age=${CACHE_TTL.ONE_DAY}, immutable`);
    const length = upstream.headers.get('content-length');
    if (length) res.setHeader('Content-Length', length);

    // Unlike pipe(), pipeline() turns a broken download into a rejection instead of an uncaught error
    await pipeline(Readable.fromWeb(upstream.body as ReadableStream), res);
  } catch (err) {
    if (res.headersSent || res.destroyed) return;
    const message = err instanceof Error ? err.message : 'Audio proxy error';
    res.status(500).json({ error: message });
  }
});

export default router;