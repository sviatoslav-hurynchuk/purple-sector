import type {
  Driver,
  DriverProfile,
  DriverSeasonStanding,
  DriverCareerStats,
} from '../../types/f1';
import { earlierCopy, getOfficialF1DriverStats, invalidateOfficialDriverCache } from '../f1-official';
import { CACHE_TTL } from '../../constants/cache';
import { DEFAULT_URLS } from '../../constants/urls';
import { cache } from '../cache';
import { allParts, isBackground } from '../background';
import { getDriverStandings } from './standings';
import { getDriverChampionshipStatus } from './championship';
import {
  TTL,
  getCurrentSeason,
  isRaceWeekend,
  jolpicaFetch,
  cachedFetch,
  mapConcurrent,
  type JolpicaResponse,
} from './client';
import type { JolpicaStandingsResponse } from './standings';

export interface DriverTable {
  season?: string;
  driverId?: string;
  Drivers: Driver[];
}

export type JolpicaDriversResponse = JolpicaResponse<'DriverTable', DriverTable>;

type CareerTotals = Pick<DriverCareerStats, 'podiums' | 'poles' | 'totalRaces'>;

interface CareerCounts {
  seconds: number;
  thirds: number;
  poles: number;
  totalRaces: number;
}

/** Career counts from Jolpica, for drivers without a formula1.com page. */
async function fetchCareerCounts(driverId: string): Promise<CareerCounts> {
  const count = async (path: string) => {
    const res = await jolpicaFetch<JolpicaResponse<'RaceTable', unknown>>(`/drivers/${driverId}/${path}.json?limit=1`);
    const total = parseInt(res.MRData.total, 10);
    if (Number.isNaN(total)) throw new Error(`Jolpica sent no total for ${driverId}/${path}`);
    return total;
  };
  const [seconds, thirds, poles, totalRaces] = await allParts([
    count('results/2'),
    count('results/3'),
    count('grid/1/results'),
    count('races'),
  ]);
  return { seconds, thirds, poles, totalRaces };
}

/**
 * A career that ended before this season no longer changes, so its counts are kept for a month.
 * The last season is part of the key: a driver who comes back gets new counts.
 */
async function getJolpicaCareerTotals(driverId: string, wins: number, lastSeason?: string): Promise<CareerTotals> {
  const isOver = lastSeason !== undefined && lastSeason < getCurrentSeason();
  const { seconds, thirds, poles, totalRaces } = isOver
    ? await cachedFetch(`f1:driver:${driverId}:career:${lastSeason}`, TTL.FINISHED_SEASON, () => fetchCareerCounts(driverId))
    : await fetchCareerCounts(driverId);
  return { podiums: wins + seconds + thirds, poles, totalRaces };
}

export interface Driver2026Entry {
  givenName: string;
  familyName: string;
  nationality: string;
  permanentNumber?: string;
  code?: string;
  constructorId: string;
  constructorName: string;
}

export const DRIVER_2026_REGISTRY: Record<string, Driver2026Entry> = {
  antonelli: { givenName: 'Andrea Kimi', familyName: 'Antonelli', nationality: 'Italian', permanentNumber: '12', code: 'ANT', constructorId: 'mercedes', constructorName: 'Mercedes' },
  russell: { givenName: 'George', familyName: 'Russell', nationality: 'British', permanentNumber: '63', code: 'RUS', constructorId: 'mercedes', constructorName: 'Mercedes' },
  hamilton: { givenName: 'Lewis', familyName: 'Hamilton', nationality: 'British', permanentNumber: '44', code: 'HAM', constructorId: 'ferrari', constructorName: 'Ferrari' },
  leclerc: { givenName: 'Charles', familyName: 'Leclerc', nationality: 'Monegasque', permanentNumber: '16', code: 'LEC', constructorId: 'ferrari', constructorName: 'Ferrari' },
  verstappen: { givenName: 'Max', familyName: 'Verstappen', nationality: 'Dutch', permanentNumber: '1', code: 'VER', constructorId: 'redbullracing', constructorName: 'Red Bull Racing' },
  max_verstappen: { givenName: 'Max', familyName: 'Verstappen', nationality: 'Dutch', permanentNumber: '1', code: 'VER', constructorId: 'redbullracing', constructorName: 'Red Bull Racing' },
  hadjar: { givenName: 'Isack', familyName: 'Hadjar', nationality: 'French', permanentNumber: '6', code: 'HAD', constructorId: 'redbullracing', constructorName: 'Red Bull Racing' },
  norris: { givenName: 'Lando', familyName: 'Norris', nationality: 'British', permanentNumber: '4', code: 'NOR', constructorId: 'mclaren', constructorName: 'McLaren' },
  piastri: { givenName: 'Oscar', familyName: 'Piastri', nationality: 'Australian', permanentNumber: '81', code: 'PIA', constructorId: 'mclaren', constructorName: 'McLaren' },
  alonso: { givenName: 'Fernando', familyName: 'Alonso', nationality: 'Spanish', permanentNumber: '14', code: 'ALO', constructorId: 'astonmartin', constructorName: 'Aston Martin' },
  stroll: { givenName: 'Lance', familyName: 'Stroll', nationality: 'Canadian', permanentNumber: '18', code: 'STR', constructorId: 'astonmartin', constructorName: 'Aston Martin' },
  gasly: { givenName: 'Pierre', familyName: 'Gasly', nationality: 'French', permanentNumber: '10', code: 'GAS', constructorId: 'alpine', constructorName: 'Alpine' },
  colapinto: { givenName: 'Franco', familyName: 'Colapinto', nationality: 'Argentine', permanentNumber: '43', code: 'COL', constructorId: 'alpine', constructorName: 'Alpine' },
  albon: { givenName: 'Alexander', familyName: 'Albon', nationality: 'Thai', permanentNumber: '23', code: 'ALB', constructorId: 'williams', constructorName: 'Williams' },
  sainz: { givenName: 'Carlos', familyName: 'Sainz', nationality: 'Spanish', permanentNumber: '55', code: 'SAI', constructorId: 'williams', constructorName: 'Williams' },
  bearman: { givenName: 'Oliver', familyName: 'Bearman', nationality: 'British', permanentNumber: '87', code: 'BEA', constructorId: 'haas', constructorName: 'Haas' },
  ocon: { givenName: 'Esteban', familyName: 'Ocon', nationality: 'French', permanentNumber: '31', code: 'OCO', constructorId: 'haas', constructorName: 'Haas' },
  hulkenberg: { givenName: 'Nico', familyName: 'Hülkenberg', nationality: 'German', permanentNumber: '27', code: 'HUL', constructorId: 'audi', constructorName: 'Audi' },
  bortoleto: { givenName: 'Gabriel', familyName: 'Bortoleto', nationality: 'Brazilian', permanentNumber: '5', code: 'BOR', constructorId: 'audi', constructorName: 'Audi' },
  lawson: { givenName: 'Liam', familyName: 'Lawson', nationality: 'New Zealander', permanentNumber: '30', code: 'LAW', constructorId: 'racingbulls', constructorName: 'Racing Bulls' },
  lindblad: { givenName: 'Arvid', familyName: 'Lindblad', nationality: 'British', permanentNumber: '41', code: 'LIN', constructorId: 'racingbulls', constructorName: 'Racing Bulls' },
  arvid_lindblad: { givenName: 'Arvid', familyName: 'Lindblad', nationality: 'British', permanentNumber: '41', code: 'LIN', constructorId: 'racingbulls', constructorName: 'Racing Bulls' },
  bottas: { givenName: 'Valtteri', familyName: 'Bottas', nationality: 'Finnish', permanentNumber: '77', code: 'BOT', constructorId: 'cadillac', constructorName: 'Cadillac' },
  perez: { givenName: 'Sergio', familyName: 'Pérez', nationality: 'Mexican', permanentNumber: '11', code: 'PER', constructorId: 'cadillac', constructorName: 'Cadillac' },
};

export function lookupDriverRegistry(key: string): Driver2026Entry | undefined {
  return Object.prototype.hasOwnProperty.call(DRIVER_2026_REGISTRY, key) ? DRIVER_2026_REGISTRY[key] : undefined;
}

// ── Drivers ──────────────────────────────────────────────────────────────────

export async function getSeasonDrivers(season?: string | number): Promise<Driver[]> {
  const s = season ? String(season) : getCurrentSeason();
  const cacheKey = `f1:drivers:${s}`;

  return cachedFetch(cacheKey, TTL.SCHEDULE_PAST, async () => {
    const data = await jolpicaFetch<JolpicaDriversResponse>(`/${s}/drivers?limit=100`);
    return data.MRData.DriverTable.Drivers ?? [];
  });
}

export function normalizeDriverId(driverId: string): string {
  const rawId = driverId.trim().toLowerCase();
  // Map aliases to official Jolpica driverId
  const idMap: Record<string, string> = {
    lindblad: 'arvid_lindblad',
    aron: 'paul_aron',
    beganovic: 'dino_beganovic',
    'nico-hulkenberg': 'hulkenberg',
    'carlos-sainz': 'sainz',
    'max-verstappen': 'max_verstappen',
    verstappen: 'max_verstappen',
    'lewis-hamilton': 'hamilton',
  };
  return idMap[rawId] ?? rawId;
}

export async function getDriverProfile(driverId: string): Promise<DriverProfile | null> {
  const rawId = driverId.trim().toLowerCase();
  const id = normalizeDriverId(rawId);
  const cacheKey = `f1:driver:profile:v4:${id}`;

  return cachedFetch<DriverProfile | null>(
    cacheKey,
    (profile) => {
      if (!profile) return TTL.NEGATIVE_CACHE;
      if (profile.isIncomplete) return CACHE_TTL.ONE_MINUTE;
      if (profile.seasonHistory.length === 0 || profile.careerStats.totalRaces === 0) return 60;
      // Adaptive TTL: Active grid drivers update frequently on race weekend
      const isActive = lookupDriverRegistry(id) !== undefined || lookupDriverRegistry(rawId) !== undefined;
      if (isActive) {
        return isRaceWeekend() ? 900 : TTL.SCHEDULE_CURRENT; // 15 mins on race weekends vs 6 hours mid-week
      }
      return TTL.SCHEDULE_PAST; // 24 hours for historical/retired drivers
    },
    async () => {
      // Current drivers have fallback data. For anyone else a failed request would turn into missing titles and wins.
      // Background work never uses it: an incomplete profile must not replace a complete one.
      const hasFallback = Boolean(lookupDriverRegistry(id) ?? lookupDriverRegistry(rawId));
      let isIncomplete = false;
      const markIncomplete = (err: unknown): void => {
        if (isBackground()) throw err;
        isIncomplete = true;
      };
      const nullIfFallback = (err: unknown): null => {
        if (!hasFallback) throw err;
        markIncomplete(err);
        return null;
      };

      // Fetch driver bio and seasons from Jolpica
      const [driverRes, seasonsRes] = await allParts([
        jolpicaFetch<JolpicaDriversResponse>(`/drivers/${id}`).catch(nullIfFallback),
        jolpicaFetch<
          JolpicaResponse<'SeasonTable', { driverId: string; Seasons: Array<{ season: string }> }>
        >(`/drivers/${id}/seasons.json?limit=100`).catch(nullIfFallback),
      ]);

      let driver: Driver | undefined = driverRes?.MRData.DriverTable.Drivers[0];

      // Smart Fallback: if Jolpica is temporarily down or has no entry, use registry fallback
      const fallbackMeta = lookupDriverRegistry(id) ?? lookupDriverRegistry(rawId);
      if (!driver) {
        if (fallbackMeta) {
          driver = {
            driverId: id,
            permanentNumber: fallbackMeta.permanentNumber,
            code: fallbackMeta.code,
            url: `${DEFAULT_URLS.F1_OFFICIAL_BASE}/en/drivers/${id.replace(/_/g, '-')}`,
            givenName: fallbackMeta.givenName,
            familyName: fallbackMeta.familyName,
            dateOfBirth: '',
            nationality: fallbackMeta.nationality,
          };
        } else {
          return null;
        }
      }

      const validDriver: Driver = driver;

      // Fetch official stats safely with givenName to prevent surname collisions
      const officialStats =
        (await getOfficialF1DriverStats(id, validDriver.givenName).catch(() => null)) ??
        (await earlierCopy<DriverProfile>(cacheKey))?.officialStats ??
        null;
      if (officialStats?.bio?.dateOfBirth && !validDriver.dateOfBirth) {
        validDriver.dateOfBirth = officialStats.bio.dateOfBirth;
      }

      const seasons = seasonsRes?.MRData?.SeasonTable?.Seasons?.map((s) => s.season) ?? [];
      const currentSeason = getCurrentSeason();

      // If Jolpica returned seasons, fetch each season's standing (cached individually with limited concurrency)
      let seasonHistory: DriverSeasonStanding[] = [];
      if (seasons.length > 0) {
        const reversedSeasons = [...seasons].reverse();
        const standingsResults = await mapConcurrent(
          reversedSeasons,
          2, // Moderate concurrency to prevent saturating Jolpica rate limits
          async (seasonYear) => {
            const isCurrent = seasonYear === currentSeason;
            return cachedFetch<DriverSeasonStanding | null>(
              `f1:driver:${id}:standing:${seasonYear}`,
              isCurrent ? 3600 : TTL.FINISHED_SEASON,
              async () => {
                const res = await jolpicaFetch<JolpicaStandingsResponse>(
                  `/${seasonYear}/drivers/${id}/driverStandings.json`
                );
                const list = res?.MRData?.StandingsTable?.StandingsLists?.[0];
                const entry = list?.DriverStandings?.[0];
                if (!entry) return null;
                return {
                  season: seasonYear,
                  round: list.round ?? '1',
                  position: entry.position,
                  points: entry.points,
                  wins: entry.wins,
                  constructors: (entry.Constructors ?? []).map((c) => ({
                    constructorId: c.constructorId,
                    name: c.name,
                  })),
                };
              },
              // No standing is an answer too. In the current season one can still appear.
              isCurrent ? 60 : CACHE_TTL.ONE_DAY
            ).catch(nullIfFallback); // Outside cachedFetch, so a failure is not stored as a missing season
          }
        );
        seasonHistory = standingsResults.filter((s): s is DriverSeasonStanding => s !== null);
      }

      // Fetch live standings and championship clinch status for the current season (Single Source of Truth)
      const racesNow = hasFallback || seasons.includes(currentSeason);
      const [liveStandings, clinchStatus] = await allParts([
        getDriverStandings(currentSeason).catch((err: unknown) => {
          if (racesNow) markIncomplete(err);
          return [];
        }),
        getDriverChampionshipStatus(currentSeason).catch((err: unknown) => {
          if (racesNow) markIncomplete(err);
          return null;
        }),
      ]);

      const liveStanding = liveStandings.find(
        (s) => s.Driver.driverId === id || s.Driver.driverId === rawId
      );

      if (liveStanding) {
        const liveConstructors =
          liveStanding.Constructors && liveStanding.Constructors.length > 0
            ? liveStanding.Constructors.map((c) => ({
                constructorId: c.constructorId,
                name: c.name,
              }))
            : fallbackMeta
            ? [{ constructorId: fallbackMeta.constructorId, name: fallbackMeta.constructorName }]
            : [];

        const liveEntry: DriverSeasonStanding = {
          season: currentSeason,
          round: '1',
          position: liveStanding.position,
          points: liveStanding.points,
          wins: liveStanding.wins,
          constructors: liveConstructors,
        };

        const activeIdx = seasonHistory.findIndex((s) => s.season === currentSeason);
        if (activeIdx >= 0) {
          seasonHistory[activeIdx] = liveEntry;
        } else {
          seasonHistory.unshift(liveEntry);
        }
      } else {
        // Ensure active season from official stats is present if missing from Jolpica
        const activeOfficialSeason = officialStats?.season?.year ?? currentSeason;
        if (officialStats?.season && !seasonHistory.some((s) => s.season === activeOfficialSeason)) {
          const constructors = fallbackMeta
            ? [
                {
                  constructorId: fallbackMeta.constructorId,
                  name: fallbackMeta.constructorName,
                },
              ]
            : [];
          seasonHistory.unshift({
            season: activeOfficialSeason,
            round: '1',
            position: officialStats.season.position || '—',
            points: officialStats.season.points || '0',
            wins: String(officialStats.season.gpWins || 0),
            constructors,
          });
        }
      }

      seasonHistory.sort((a, b) => Number(b.season) - Number(a.season));

      // Reconcile officialStats season and career points with live standings delta
      if (officialStats?.season && liveStanding) {
        const livePoints = parseFloat(liveStanding.points || '0');
        const officialPoints = parseFloat(officialStats.season.points || '0');
        const pointsDelta = livePoints - officialPoints;

        if (pointsDelta > 0) {
          officialStats.season.points = liveStanding.points;
          officialStats.season.position = liveStanding.position;
          officialStats.season.gpWins = Math.max(
            officialStats.season.gpWins,
            parseInt(liveStanding.wins || '0', 10)
          );
          if (officialStats.career) {
            officialStats.career.careerPoints += pointsDelta;
          }
        }
      }

      // Check whether this driver has mathematically clinched the World Championship
      const isClinchedChampion =
        !!clinchStatus?.isClinched &&
        (clinchStatus.championId === id || clinchStatus.championId === rawId);

      // Fallback for rookie drivers without past season standings history
      if (seasonHistory.length === 0) {
        const rookieFallbackMeta = lookupDriverRegistry(id) ?? lookupDriverRegistry(rawId);
        if (rookieFallbackMeta && officialStats?.season) {
          seasonHistory = [
            {
              season: officialStats.season.year ?? getCurrentSeason(),
              round: '1',
              position: officialStats.season.position || '—',
              points: officialStats.season.points || '0',
              wins: String(officialStats.season.gpWins || 0),
              constructors: [
                {
                  constructorId: rookieFallbackMeta.constructorId,
                  name: rookieFallbackMeta.constructorName,
                },
              ],
            },
          ];
        }
      }

      const calcWins = () => {
        const liveWins = liveStanding ? parseInt(liveStanding.wins || '0', 10) : 0;
        if (officialStats?.career) {
          const m = officialStats.career.highestRaceFinish.match(/1\s*\(x(\d+)\)/);
          if (m) return Math.max(parseInt(m[1], 10), liveWins);
          if (officialStats.career.highestRaceFinish === '1') return Math.max(1, liveWins);
        }
        return Math.max(
          seasonHistory.reduce((sum, s) => sum + parseInt(s.wins || '0', 10), 0),
          liveWins
        );
      };

      // formula1.com counts a new title late and has no pages for most retired champions
      const pastTitles = seasonHistory.filter((s) => s.season < currentSeason && s.position === '1').length;
      const championships = Math.max(
        officialStats?.career?.worldChampionships ?? 0,
        pastTitles + (isClinchedChampion ? 1 : 0)
      );

      const wins = calcWins();
      const official = officialStats?.career;
      const totals: CareerTotals = official
        ? { podiums: official.podiums, poles: official.polePositions, totalRaces: official.grandsPrixEntered }
        : ((await getJolpicaCareerTotals(id, wins, seasons.at(-1)).catch(nullIfFallback)) ?? { podiums: 0, poles: 0, totalRaces: 0 });
      const careerStats: DriverCareerStats = { wins, championships, ...totals };

      return {
        driver: validDriver,
        careerStats,
        seasonHistory,
        officialStats,
        isClinchedChampion,
        expectedSeasonsCount: seasons.length,
        isIncomplete,
      };
    }
  );
}

/**
 * Invalidates cached driver profile and official scraped stats for a given driver.
 */
export async function invalidateDriverProfileCache(driverId: string): Promise<void> {
  const rawId = driverId.trim().toLowerCase();
  await Promise.allSettled([
    cache.del(`f1:driver:profile:v4:${rawId}`),
    invalidateOfficialDriverCache(rawId),
  ]);
}

/**
 * Invalidates all active 2026 grid drivers' cached profiles and official scraped stats.
 * Used for post-race cache warming and event-driven refresh.
 */
export async function invalidateActiveDriverProfilesCache(): Promise<void> {
  const driverIds = Object.keys(DRIVER_2026_REGISTRY);
  await Promise.allSettled(driverIds.map((did) => invalidateDriverProfileCache(did)));
}
