import type {
  Race,
  Driver,
  Constructor,
  QualifyingResultEntry,
} from '../../types/f1';
import { allParts, inFlightKey } from '../background';
import { registerRaceCalendar } from '../../utils/season';
import {
  TTL,
  getCurrentSeason,
  getNextRaceTTL,
  getUpcomingRaceTTL,
  jolpicaFetch,
  cachedFetch,
  type JolpicaResponse,
} from './client';

export interface RaceResultEntry {
  number: string;
  position: string;
  positionText: string;
  points: string;
  Driver: Driver;
  Constructor: Constructor;
  grid: string;
  laps: string;
  status: string;
  Time?: {
    millis: string;
    time: string;
  };
  FastestLap?: {
    rank: string;
    lap: string;
    Time: {
      time: string;
    };
    AverageSpeed: {
      units: string;
      speed: string;
    };
  };
}

export interface RaceResult extends Race {
  Results?: RaceResultEntry[];
  SprintResults?: RaceResultEntry[];
  QualifyingResults?: QualifyingResultEntry[];
}

export interface RaceTable {
  season: string;
  round?: string;
  Races: Race[];
}

export interface RaceResultsTable {
  season: string;
  round?: string;
  Races: RaceResult[];
}

export type JolpicaRacesResponse = JolpicaResponse<'RaceTable', RaceTable>;
export type JolpicaRaceResultsResponse = JolpicaResponse<'RaceTable', RaceResultsTable>;

// ── Race Schedule ────────────────────────────────────────────────────────────

export async function getRaceSchedule(season: string | number): Promise<Race[]> {
  const s = String(season) === 'current' ? getCurrentSeason() : String(season);
  const ttl = s === getCurrentSeason() ? TTL.SCHEDULE_CURRENT : TTL.SCHEDULE_PAST;

  const races = await cachedFetch(`f1:schedule:${s}`, ttl, async () => {
    const data = await jolpicaFetch<JolpicaRacesResponse>(`/${s}`);
    return data.MRData.RaceTable.Races;
  });
  registerRaceCalendar(s, races ?? []);
  return races;
}

// ── Race Result / Detail ─────────────────────────────────────────────────────

export async function getRaceResult(
  season: string | number,
  round: string | number
): Promise<RaceResult | Race | null> {
  const s = String(season);
  const r = String(round);
  const cacheKey = `f1:race:${s}:${r}`;

  return cachedFetch<RaceResult | Race | null>(
    cacheKey,
    (data) => {
      if (!data) return TTL.NEGATIVE_CACHE;
      const hasResults = 'Results' in data && Array.isArray(data.Results) && data.Results.length > 0;
      return hasResults ? TTL.RACE_WITH_RESULTS : getUpcomingRaceTTL();
    },
    async () => {
      // 1. Fetch race schedule details (let upstream errors propagate for outages)
      const scheduleRes = await jolpicaFetch<JolpicaRacesResponse>(`/${s}/${r}`);
      const scheduleRace = scheduleRes.MRData.RaceTable.Races[0];

      if (!scheduleRace) {
        return null;
      }

      // 2. Fetch results, sprint, and qualifying in parallel. Sessions that were not held are empty lists,
      //    so an error is a real failure and must not be stored as a race without that session.
      const [resultsRes, sprintRes, qualyRes] = await allParts([
        jolpicaFetch<JolpicaRaceResultsResponse>(`/${s}/${r}/results`),
        jolpicaFetch<JolpicaResponse<'RaceTable', { season: string; round?: string; Races: RaceResult[] }>>(`/${s}/${r}/sprint`),
        jolpicaFetch<JolpicaResponse<'RaceTable', { season: string; round?: string; Races: { QualifyingResults?: QualifyingResultEntry[] }[] }>>(`/${s}/${r}/qualifying`),
      ]);

      const resultsRace = resultsRes?.MRData.RaceTable.Races[0];
      const sprintRace = sprintRes?.MRData.RaceTable.Races[0];
      const qualyRace = qualyRes?.MRData.RaceTable.Races[0];

      const merged: RaceResult = {
        ...scheduleRace,
        ...(resultsRace || {}),
      } as RaceResult;

      if (resultsRace?.Results && resultsRace.Results.length > 0) {
        merged.Results = resultsRace.Results;
      }

      if (sprintRace?.SprintResults && sprintRace.SprintResults.length > 0) {
        merged.SprintResults = sprintRace.SprintResults;
      }

      if (qualyRace?.QualifyingResults && qualyRace.QualifyingResults.length > 0) {
        merged.QualifyingResults = qualyRace.QualifyingResults;
      }

      return merged;
    }
  );
}

// ── Results of a Season ──────────────────────────────────────────────────────

const inFlightSeasonResults = new Map<string, Promise<RaceResult[]>>();

/**
 * All race results of a season. A race can be split between two entries of the list. Callers must not change it:
 * head-to-head and reliability share the running requests when they are loaded together. Nothing is stored.
 */
export function getSeasonResults(season: string): Promise<RaceResult[]> {
  const flight = inFlightKey(season);
  const existing = inFlightSeasonResults.get(flight);
  if (existing) return existing;
  const promise = fetchSeasonList(season, 'results').finally(() => inFlightSeasonResults.delete(flight));
  inFlightSeasonResults.set(flight, promise);
  return promise;
}

/** All qualifying results of a season, in the same form. */
export function getSeasonQualifying(season: string): Promise<RaceResult[]> {
  return fetchSeasonList(season, 'qualifying');
}

/** For callers that have loaded the lists already, for example to check them first. */
export interface SeasonLists {
  results: RaceResult[];
  qualifying: RaceResult[];
}

async function fetchSeasonList(season: string, path: 'results' | 'qualifying'): Promise<RaceResult[]> {
  const fetchPage = (page: number) =>
    jolpicaFetch<JolpicaRaceResultsResponse>(`/${season}/${path}?limit=100&offset=${page * 100}`);
  const first = await fetchPage(0);
  const pageCount = Math.ceil((parseInt(first.MRData.total, 10) || 0) / 100);
  const others = await allParts(Array.from({ length: Math.max(pageCount - 1, 0) }, (_, i) => fetchPage(i + 1)));
  return [first, ...others].flatMap((page) => page.MRData.RaceTable.Races ?? []);
}

// ── Next Race ────────────────────────────────────────────────────────────────

export async function getNextRace(): Promise<Race | null> {
  return cachedFetch('f1:next-race', getNextRaceTTL(), async () => {
    const data = await jolpicaFetch<JolpicaRacesResponse>('/current/next');
    return data.MRData.RaceTable.Races[0] ?? null;
  });
}
