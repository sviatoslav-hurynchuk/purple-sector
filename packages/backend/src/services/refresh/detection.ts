import type { Race } from '../../types/f1';
import { backgroundRequestCount } from '../background';
import {
  getRaceSchedule,
  jolpicaFetch,
  type JolpicaRaceResultsResponse,
  type JolpicaStandingsResponse,
} from '../jolpica';
import { hasLapsAndRadio } from '../openf1';
import { logFailure } from './failure';
import { detailsKey, endedSessions, isDue, SESSION_RESULTS, sessionKey } from './sessions';
import { contentHash, RETRY_MS, type RefreshState } from './state';

/** Jolpica requests that one look for changes may send. The rest waits for the next run. */
const DETECTION_REQUESTS = 5;
const DETECTION_TIMEOUT_MS = 10_000;

export interface FoundSession {
  key: string;
  round: string;
  /** Missing while there are no results. */
  hash?: string;
}

export interface FoundDetails {
  round: string;
  laps: boolean;
  pitStops: boolean;
  openF1: boolean;
  /** False when a question is left for the next run. */
  isAllAsked: boolean;
}

export interface Findings {
  races: Race[];
  /** Sessions that can still get or change results. */
  recentKeys: Set<string>;
  sessions: FoundSession[];
  /** Missing when nobody had to ask or a request failed. */
  standings?: { hash: string; round?: string };
  details: FoundDetails[];
}

/** Asks Jolpica past the cache what has changed since the last refresh. */
export async function detect(state: RefreshState, season: string, now: number): Promise<Findings> {
  const lastAllowed = backgroundRequestCount() + DETECTION_REQUESTS;
  /** Undefined when no request is left or it failed. Not repeated here, because the next run asks again. */
  const ask = async <T>(path: string): Promise<T | undefined> => {
    if (backgroundRequestCount() >= lastAllowed) return undefined;
    try {
      return await jolpicaFetch<T>(`/${season}/${path}`, DETECTION_TIMEOUT_MS, 0);
    } catch (err) {
      logFailure(`Check of ${path}`, err);
      return undefined;
    }
  };

  const races = (await getRaceSchedule(season)) ?? [];
  const ended = endedSessions(races, now).map((entry) => {
    const key = sessionKey(season, entry.round, entry.session);
    return { ...entry, key, known: state.sessions[key] };
  });
  const findings: Findings = { races, recentKeys: new Set(ended.map(({ key }) => key)), sessions: [], details: [] };

  // Results can be corrected, so sessions seen before are asked for too, after the new ones
  const due = ended
    .filter(({ endedAt, known }) => isDue(endedAt, known?.checkedAt, now))
    .sort((a, b) => Number(!!a.known?.hash) - Number(!!b.known?.hash) || b.endedAt - a.endedAt);

  if (due.length > 0) {
    const drivers = await ask<JolpicaStandingsResponse>('driverStandings');
    const teams = await ask<JolpicaStandingsResponse>('constructorStandings');
    if (drivers && teams) {
      const driverList = drivers.MRData.StandingsTable.StandingsLists[0];
      const teamList = teams.MRData.StandingsTable.StandingsLists[0];
      findings.standings = {
        hash: contentHash([driverList?.DriverStandings ?? [], teamList?.ConstructorStandings ?? []]),
        round: driverList?.round,
      };
    }
  }
  for (const { key, round, session } of due) {
    const { path, field } = SESSION_RESULTS[session];
    const answer = await ask<JolpicaRaceResultsResponse>(`${round}/${path}`);
    if (!answer) continue;
    const results = answer.MRData.RaceTable.Races[0]?.[field];
    findings.sessions.push({ key, round, hash: results?.length ? contentHash(results) : undefined });
  }

  for (const { key, round, session, endedAt, known: knownResults } of [...ended].reverse()) {
    const known = state.details[detailsKey(season, round)];
    if (session !== 'race' || (known?.laps && known.pitStops && known.openF1)) continue;
    if (!isDue(endedAt, known?.checkedAt, now)) continue;
    if (known?.failedAt !== undefined && now - known.failedAt < RETRY_MS) continue;
    // Before the results are out, laps can still be those of a race in progress
    if (!knownResults?.hash && !findings.sessions.some((found) => found.key === key && found.hash)) continue;
    findings.details.push(await detectDetails(season, round, known, ask));
  }
  return findings;
}

async function detectDetails(
  season: string,
  round: string,
  known: RefreshState['details'][string] | undefined,
  ask: <T>(path: string) => Promise<T | undefined>
): Promise<FoundDetails> {
  const isAvailable = async (path: string) => {
    const answer = await ask<JolpicaRaceResultsResponse>(`${round}/${path}?limit=1`);
    return answer && answer.MRData.RaceTable.Races.length > 0;
  };
  const laps = known?.laps || (await isAvailable('laps'));
  const pitStops = known?.pitStops || (await isAvailable('pitstops'));
  const openF1 =
    known?.openF1 ||
    (await hasLapsAndRadio(season, round).catch((err: unknown) => logFailure(`OpenF1 check of round ${round}`, err)));
  return {
    round,
    laps: !!laps,
    pitStops: !!pitStops,
    openF1: !!openF1,
    isAllAsked: laps !== undefined && pitStops !== undefined && openF1 !== undefined,
  };
}
