import type {
  RaceSessionData,
  RaceHighlight,
  RaceResultEntry,
  Race,
  RaceResult,
  TireStint,
  RaceEvent,
  WeatherSnapshot,
  LapSectorTiming,
  PitStopDetail,
  TeamRadioClip,
} from '../types/f1';
import type {
  OpenF1Session,
  OpenF1Driver,
  OpenF1Lap,
  OpenF1Stint,
  OpenF1RaceControl,
  OpenF1Weather,
  OpenF1Pit,
  OpenF1TeamRadio,
} from '../types/openf1-types';
import { cache } from './cache';
import { allParts, fallbackForVisitors, guardWrite, inFlightKey, isBackground } from './background';
import { getRaceSchedule, getRaceResult } from './jolpica';
import { correlateRaceHighlights } from './race-highlights';
import {
  mapStints,
  mapRaceControlEvents,
  mapWeather,
  mapLapSectorTimings,
  mapPitStops,
  mapTeamRadio,
} from './openf1-mapper';
import { CACHE_TTL, DEFAULT_URLS } from '../constants';

const BASE_URL = DEFAULT_URLS.OPENF1_BASE;

const TTL = {
  SESSIONS_CURRENT: CACHE_TTL.SIX_HOURS,
  SESSIONS_PAST: CACHE_TTL.ONE_DAY,
  ENRICHED_RACE: CACHE_TTL.ONE_DAY,
  FINAL_HIGHLIGHTS: CACHE_TTL.THIRTY_DAYS,
  NEGATIVE_CACHE: CACHE_TTL.FIVE_MINUTES,
} as const;

// ── OpenF1 Throttled Request Queue (3 req/sec limit) ─────────────────────────

interface OpenF1QueueItem {
  url: string;
  options: RequestInit;
  retries: number;
  timeoutMs: number;
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
}

const OPENF1_QUEUE: OpenF1QueueItem[] = [];
let activeOpenF1Count = 0;
const MAX_OPENF1_CONCURRENCY = 2;
const MIN_OPENF1_INTERVAL_MS = 350; // Max ~2.85 req/sec (safe under 3 req/sec limit)
const MAX_OPENF1_QUEUE_CAPACITY = 200;
let nextScheduledOpenF1Time = 0;

function enqueueOpenF1Request(
  url: string,
  options: RequestInit = {},
  retries = 3,
  timeoutMs = 12000
): Promise<Response> {
  const token = process.env.OPENF1_TOKEN || process.env.OPENF1_API_KEY;
  const headers = new Headers(options.headers || {});
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const mergedOptions: RequestInit = { ...options, headers };

  return new Promise((resolve, reject) => {
    if (OPENF1_QUEUE.length >= MAX_OPENF1_QUEUE_CAPACITY) {
      reject(new Error(`OpenF1 request queue is full (${MAX_OPENF1_QUEUE_CAPACITY} pending). Server overloaded.`));
      return;
    }
    OPENF1_QUEUE.push({ url, options: mergedOptions, retries, timeoutMs, resolve, reject });
    processOpenF1Queue();
  });
}

function processOpenF1Queue(): void {
  if (OPENF1_QUEUE.length === 0 || activeOpenF1Count >= MAX_OPENF1_CONCURRENCY) return;

  const now = Date.now();
  const scheduledTime = Math.max(now, nextScheduledOpenF1Time);
  nextScheduledOpenF1Time = scheduledTime + MIN_OPENF1_INTERVAL_MS;
  const delay = Math.max(0, scheduledTime - now);

  const item = OPENF1_QUEUE.shift();
  if (!item) return;

  activeOpenF1Count++;

  setTimeout(async () => {
    try {
      let lastError: unknown;
      for (let attempt = 0; attempt <= item.retries; attempt++) {
        try {
          const signal = AbortSignal.timeout(item.timeoutMs);
          const res = await fetch(item.url, { ...item.options, signal });

          if ((res.status === 429 || res.status >= 500) && attempt < item.retries) {
            await res.body?.cancel().catch(() => {});
            const backoff = 1000 * Math.pow(1.8, attempt) + Math.random() * 300;
            console.warn(
              `[OpenF1] HTTP ${res.status} for ${item.url}. Backing off ${Math.round(backoff)}ms (attempt ${attempt + 1}/${item.retries})...`
            );
            await new Promise((r) => setTimeout(r, backoff));
            continue;
          }

          item.resolve(res);
          return;
        } catch (err) {
          lastError = err;
          if (attempt < item.retries) {
            const backoff = 1000 * Math.pow(1.8, attempt);
            console.warn(`[OpenF1] Network error for ${item.url}. Retrying in ${Math.round(backoff)}ms...`);
            await new Promise((r) => setTimeout(r, backoff));
          }
        }
      }
      item.reject(lastError ?? new Error(`Failed to fetch ${item.url}`));
    } finally {
      activeOpenF1Count--;
      processOpenF1Queue();
    }
  }, delay);
}

// ── Generic OpenF1 Fetch Helper ──────────────────────────────────────────────

export async function openF1Fetch<T>(
  endpoint: string,
  params: Record<string, string | number | undefined> = {},
  timeoutMs = 12000
): Promise<T[]> {
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const queryParts: string[] = [];

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      if (key.endsWith('>=') || key.endsWith('<=') || key.endsWith('>') || key.endsWith('<')) {
        queryParts.push(`${key}${encodeURIComponent(String(value))}`);
      } else {
        queryParts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
      }
    }
  }

  const queryString = queryParts.join('&');
  const url = `${BASE_URL}${cleanEndpoint}${queryString ? `?${queryString}` : ''}`;
  const res = await enqueueOpenF1Request(url, {}, 3, timeoutMs);

  if (!res.ok) {
    if (res.status === 404) return [];
    if (res.status === 401) {
      let detail = 'Live F1 session in progress. Global API access is restricted to authenticated users until the session ends.';
      try {
        const body = (await res.json()) as { detail?: string };
        if (body?.detail) detail = body.detail;
      } catch {}
      const authErr = new Error(detail) as Error & { status?: number; isLiveRestricted?: boolean };
      authErr.status = 401;
      authErr.isLiveRestricted = true;
      throw authErr;
    }
    throw new Error(`OpenF1 API error: ${res.status} — ${url}`);
  }

  const data = await res.json();
  return Array.isArray(data) ? (data as T[]) : [];
}

// ── Cache-Aside Wrapper with Stampede & Negative Caching ──────────────────────

interface NegativeCacheSentinel {
  __negativeCache: true;
}

function isNegativeCacheSentinel(val: unknown): val is NegativeCacheSentinel {
  return (
    typeof val === 'object' &&
    val !== null &&
    '__negativeCache' in val &&
    (val as NegativeCacheSentinel).__negativeCache
  );
}

const inFlight = new Map<string, Promise<unknown>>();

/**
 * An empty list is kept only for a short time, because OpenF1 may simply not have the data yet.
 * The lifetime can be a function called after loading; undefined means that the value is not stored.
 */
async function cachedFetch<T>(
  key: string,
  ttlSeconds: number | (() => number | undefined),
  fetcher: () => Promise<T>,
  negativeTtl = TTL.NEGATIVE_CACHE
): Promise<T> {
  const cached = await cache.get<T | NegativeCacheSentinel>(key);
  if (cached !== null && cached !== undefined) {
    if (isNegativeCacheSentinel(cached)) {
      console.log(`[Cache NEGATIVE HIT] ${key}`);
      return null as T;
    }
    console.log(`[Cache HIT] ${key}`);
    return cached as T;
  }

  console.log(`[Cache MISS] ${key}`);

  const flight = inFlightKey(key);
  const existing = inFlight.get(flight);
  if (existing) {
    console.log(`[Cache] Deduplicating in-flight request for key: ${key}`);
    return existing as Promise<T>;
  }

  const store = guardWrite(key);
  const promise = fetcher()
    .then(async (fresh) => {
      if (fresh !== null && fresh !== undefined) {
        const isEmptyList = Array.isArray(fresh) && fresh.length === 0;
        const ttl = typeof ttlSeconds === 'function' ? ttlSeconds() : ttlSeconds;
        if (ttl !== undefined) await store(() => cache.set(key, fresh, isEmptyList ? TTL.NEGATIVE_CACHE : ttl));
      } else {
        const sentinel: NegativeCacheSentinel = { __negativeCache: true };
        await store(() => cache.set(key, sentinel, negativeTtl));
      }
      inFlight.delete(flight);
      return fresh;
    })
    .catch((err: unknown) => {
      inFlight.delete(flight);
      throw err;
    });

  inFlight.set(flight, promise);
  return promise;
}

// ── Session Resolver: (season, round) -> sessionKey ─────────────────────────

export interface ResolvedSessionMeta {
  sessionKey: number;
  meetingKey: number;
  sessionName: string;
  circuitShortName: string;
  countryName: string;
  dateStart: string;
}

/** How far the OpenF1 date of a session may be from the race date in the schedule. */
const MAX_SESSION_SHIFT_MS = 3 * CACHE_TTL.ONE_DAY * 1000;

function raceStart(race: Race): string {
  return `${race.date}T${race.time ?? '00:00:00Z'}`;
}

/**
 * Resolves OpenF1 session_key and meeting_key for a given (season, round).
 * OpenF1 has data for seasons >= 2023. It can list a race later than Jolpica, and it also lists cancelled ones,
 * so a session is only accepted near the scheduled date. Returns null when there is none.
 */
export async function resolveSessionKey(
  season: string | number,
  round: string | number,
  sessionType = 'Race'
): Promise<ResolvedSessionMeta | null> {
  const year = parseInt(String(season), 10);
  const rNum = parseInt(String(round), 10);

  if (isNaN(year) || year < 2023 || isNaN(rNum) || rNum < 1) {
    return null;
  }

  const cacheKey = `f1:openf1:session_map:v3:${year}:${rNum}:${sessionType.toLowerCase()}`;

  return cachedFetch<ResolvedSessionMeta | null>(cacheKey, TTL.SESSIONS_PAST, async () => {
    // 1. Fetch Jolpica schedule to find target race name, date and circuit details.
    const schedule = await getRaceSchedule(year);
    const targetJolpicaRace = schedule.find((r) => parseInt(r.round, 10) === rNum);
    if (!targetJolpicaRace) return null;

    // 2. Fetch all OpenF1 sessions for this year
    const sessions = await openF1Fetch<OpenF1Session>('/sessions', { year });
    if (!sessions || sessions.length === 0) return null;

    // Filter sessions near the race by strict name ('Race', 'Sprint', 'Qualifying')
    const raceStartMs = Date.parse(raceStart(targetJolpicaRace));
    const typeMatchingSessions = sessions
      .filter((s) => !s.is_cancelled && Math.abs(Date.parse(s.date_start) - raceStartMs) <= MAX_SESSION_SHIFT_MS)
      .filter((s) => {
        const name = (s.session_name ?? '').toLowerCase();
        const type = (s.session_type ?? '').toLowerCase();
        const target = sessionType.toLowerCase();

        if (target === 'race') {
          return name === 'race';
        }
        if (target === 'sprint') {
          return name === 'sprint';
        }
        if (target === 'qualifying') {
          return name.includes('qualifying');
        }
        return name === target || type === target;
      })
      .sort((a, b) => new Date(a.date_start).getTime() - new Date(b.date_start).getTime());

    if (typeMatchingSessions.length === 0) return null;

    // Correlate with Jolpica schedule (date / circuit / country)
    const jDate = targetJolpicaRace.date; // e.g. "2026-07-05"
    const jCircuit = targetJolpicaRace.Circuit.circuitName.toLowerCase();
    const jLoc = targetJolpicaRace.Circuit.Location.locality.toLowerCase();
    const jCountry = targetJolpicaRace.Circuit.Location.country.toLowerCase();

    const matchedSession =
      // 1. Exact date match (highest confidence)
      typeMatchingSessions.find((s) => s.date_start.startsWith(jDate)) ??
      // 2. Circuit or locality match
      typeMatchingSessions.find((s) => {
        const sCircuit = (s.circuit_short_name ?? '').toLowerCase();
        const sLoc = (s.location ?? '').toLowerCase();
        return (sCircuit && jCircuit.includes(sCircuit)) || (sLoc && jLoc.includes(sLoc));
      }) ??
      // 3. Country match
      typeMatchingSessions.find((s) => {
        const sCountry = (s.country_name ?? '').toLowerCase();
        return sCountry && jCountry.includes(sCountry);
      });

    if (!matchedSession) return null;

    return {
      sessionKey: matchedSession.session_key,
      meetingKey: matchedSession.meeting_key,
      sessionName: matchedSession.session_name,
      circuitShortName: matchedSession.circuit_short_name,
      countryName: matchedSession.country_name,
      dateStart: matchedSession.date_start,
    };
  });
}

// ── Driver Identification & Number Mapping ───────────────────────────────────

const FALLBACK_NUMBER_TO_DRIVER_ID: Record<number, string> = {
  1: 'max_verstappen',
  11: 'perez',
  44: 'hamilton',
  63: 'russell',
  16: 'leclerc',
  55: 'sainz',
  4: 'norris',
  81: 'piastri',
  14: 'alonso',
  18: 'stroll',
  10: 'gasly',
  31: 'ocon',
  23: 'albon',
  2: 'sargeant',
  43: 'colapinto',
  3: 'ricciardo',
  22: 'tsunoda',
  30: 'lawson',
  77: 'bottas',
  24: 'zhou',
  27: 'hulkenberg',
  20: 'magnussen',
  21: 'de_vries',
  38: 'bearman',
  87: 'bearman',
  12: 'antonelli',
  6: 'hadjar',
  5: 'bortoleto',
  41: 'arvid_lindblad',
};

const DRIVER_SLUGS_BY_CODE: Record<string, string> = {
  NOR: 'norris',
  VER: 'max_verstappen',
  HAM: 'hamilton',
  RUS: 'russell',
  LEC: 'leclerc',
  SAI: 'sainz',
  PIA: 'piastri',
  ANT: 'antonelli',
  ALO: 'alonso',
  STR: 'stroll',
  GAS: 'gasly',
  OCO: 'ocon',
  ALB: 'albon',
  TSU: 'tsunoda',
  LAW: 'lawson',
  BOT: 'bottas',
  ZHO: 'zhou',
  HUL: 'hulkenberg',
  MAG: 'magnussen',
  BEA: 'bearman',
  HAD: 'hadjar',
  BOR: 'bortoleto',
  COL: 'colapinto',
  PER: 'perez',
  RIC: 'ricciardo',
  SAR: 'sargeant',
  LIN: 'arvid_lindblad',
  DEV: 'de_vries',
};

const DRIVER_SLUGS_BY_LASTNAME: Record<string, string> = {
  'de vries': 'de_vries',
  devries: 'de_vries',
  verstappen: 'max_verstappen',
  norris: 'norris',
  hamilton: 'hamilton',
  russell: 'russell',
  leclerc: 'leclerc',
  sainz: 'sainz',
  piastri: 'piastri',
  antonelli: 'antonelli',
  alonso: 'alonso',
  stroll: 'stroll',
  gasly: 'gasly',
  ocon: 'ocon',
  albon: 'albon',
  tsunoda: 'tsunoda',
  lawson: 'lawson',
  bottas: 'bottas',
  zhou: 'zhou',
  hulkenberg: 'hulkenberg',
  hülkenberg: 'hulkenberg',
  magnussen: 'magnussen',
  bearman: 'bearman',
  hadjar: 'hadjar',
  bortoleto: 'bortoleto',
  colapinto: 'colapinto',
  perez: 'perez',
  pérez: 'perez',
  ricciardo: 'ricciardo',
  sargeant: 'sargeant',
  lindblad: 'arvid_lindblad',
};

/** Maps driver numbers to Jolpica driverId slugs. Numbers missing from the list come from the fallback registry. */
function mapDriverNumbers(openF1Drivers: OpenF1Driver[]): Record<string, string> {
  const result: Record<string, string> = {};

  // 1. First, populate from live OpenF1 session drivers (takes precedence)
  for (const d of openF1Drivers) {
    if (d.driver_number) {
      const codeUpper = d.name_acronym ? d.name_acronym.trim().toUpperCase() : undefined;
      const slugByCode = codeUpper ? DRIVER_SLUGS_BY_CODE[codeUpper] : undefined;
      const lastNameLower = d.last_name ? d.last_name.trim().toLowerCase() : undefined;
      const slugByLastName = lastNameLower
        ? DRIVER_SLUGS_BY_LASTNAME[lastNameLower] ?? DRIVER_SLUGS_BY_LASTNAME[lastNameLower.replace(/\s+/g, '')]
        : undefined;
      const fallbackSlug = FALLBACK_NUMBER_TO_DRIVER_ID[d.driver_number];
      const derivedSlug = d.last_name
        ? `${d.first_name || ''}_${d.last_name}`.trim().toLowerCase().replace(/\s+/g, '_')
        : undefined;

      // Priority resolution:
      // 1. Acronym (100% robust across car number changes, e.g. Norris #4 -> #1)
      // 2. Normalized surname mapping (e.g. "de Vries" -> "de_vries", "Verstappen" -> "max_verstappen")
      // 3. Exact match in DRIVER_SLUGS_BY_CODE by uppercase surname
      // 4. Fallback number match if surname matches fallback slug
      // 5. Normalized surname with underscores (e.g. "de vries" -> "de_vries")
      // 6. Fallback number
      // 7. Derived full name slug
      const resolvedSlug =
        slugByCode ||
        slugByLastName ||
        (lastNameLower && DRIVER_SLUGS_BY_CODE[lastNameLower.toUpperCase()]) ||
        (fallbackSlug && lastNameLower && fallbackSlug.includes(lastNameLower.replace(/\s+/g, '_')) ? fallbackSlug : undefined) ||
        (lastNameLower ? lastNameLower.replace(/\s+/g, '_') : undefined) ||
        fallbackSlug ||
        derivedSlug ||
        `driver_${d.driver_number}`;

      result[String(d.driver_number)] = resolvedSlug;
    }
  }

  // 2. Fill remaining numbers from the fallback registry (only for numbers not reported by OpenF1)
  for (const [numStr, slug] of Object.entries(FALLBACK_NUMBER_TO_DRIVER_ID)) {
    if (!(numStr in result)) {
      result[numStr] = slug;
    }
  }

  return result;
}

/** Rebuilds the Map from the plain record, which is what the cache can store. */
function recordToMap(record: Record<string, string>): Map<number, string> {
  return new Map(Object.entries(record).map(([numStr, slug]) => [parseInt(numStr, 10), slug]));
}

/**
 * Builds a Map of OpenF1 driver_number -> Jolpica driverId slug.
 * When the driver list fails to load, visitors get fallback numbers, and these are stored too: live timing relies
 * on it. Race data must not use this map, which can hold fallback numbers for a day.
 */
export async function buildDriverMap(sessionKey: number): Promise<Map<number, string>> {
  const cacheKey = `f1:openf1:driver_map:v4:${sessionKey}`;
  const record = await cachedFetch<Record<string, string>>(cacheKey, TTL.SESSIONS_PAST, async () =>
    mapDriverNumbers(
      await openF1Fetch<OpenF1Driver>('/drivers', { session_key: sessionKey }).catch(fallbackForVisitors([]))
    )
  );
  return recordToMap(record);
}

/** Without the list every number would come from the fallback registry, which names wrong drivers in some seasons. */
function requireDrivers(openF1Drivers: OpenF1Driver[]): OpenF1Driver[] {
  if (openF1Drivers.length === 0) throw new Error('OpenF1 returned no drivers for the session.');
  return openF1Drivers;
}

// ── Raw Data Getters ─────────────────────────────────────────────────────────

export async function getOpenF1Sessions(year: number): Promise<OpenF1Session[]> {
  const cacheKey = `f1:openf1:sessions:${year}`;
  const isCurrent = year === new Date().getFullYear();
  const ttl = isCurrent ? TTL.SESSIONS_CURRENT : TTL.SESSIONS_PAST;

  return cachedFetch<OpenF1Session[]>(cacheKey, ttl, () =>
    openF1Fetch<OpenF1Session>('/sessions', { year })
  );
}

export async function getOpenF1Drivers(sessionKey: number): Promise<OpenF1Driver[]> {
  const cacheKey = `f1:openf1:drivers:${sessionKey}`;
  return cachedFetch<OpenF1Driver[]>(cacheKey, TTL.SESSIONS_PAST, () =>
    openF1Fetch<OpenF1Driver>('/drivers', { session_key: sessionKey })
  );
}

export async function getOpenF1Stints(sessionKey: number): Promise<OpenF1Stint[]> {
  const cacheKey = `f1:openf1:stints:${sessionKey}`;
  return cachedFetch<OpenF1Stint[]>(cacheKey, TTL.ENRICHED_RACE, () =>
    openF1Fetch<OpenF1Stint>('/stints', { session_key: sessionKey })
  );
}

export async function getOpenF1RaceControlEvents(sessionKey: number): Promise<OpenF1RaceControl[]> {
  const cacheKey = `f1:openf1:race_control:v3:${sessionKey}`;
  return cachedFetch<OpenF1RaceControl[]>(cacheKey, TTL.ENRICHED_RACE, () =>
    openF1Fetch<OpenF1RaceControl>('/race_control', { session_key: sessionKey })
  );
}

export async function getOpenF1Weather(sessionKey: number): Promise<OpenF1Weather[]> {
  const cacheKey = `f1:openf1:weather:${sessionKey}`;
  return cachedFetch<OpenF1Weather[]>(cacheKey, TTL.ENRICHED_RACE, () =>
    openF1Fetch<OpenF1Weather>('/weather', { session_key: sessionKey })
  );
}

export async function getOpenF1Laps(sessionKey: number, driverNumber?: number): Promise<OpenF1Lap[]> {
  const cacheKey = driverNumber
    ? `f1:openf1:laps:${sessionKey}:${driverNumber}`
    : `f1:openf1:laps:${sessionKey}:all`;

  return cachedFetch<OpenF1Lap[]>(cacheKey, TTL.ENRICHED_RACE, () =>
    openF1Fetch<OpenF1Lap>('/laps', { session_key: sessionKey, driver_number: driverNumber })
  );
}

export async function getOpenF1Pit(sessionKey: number): Promise<OpenF1Pit[]> {
  const cacheKey = `f1:openf1:pit:${sessionKey}`;
  return cachedFetch<OpenF1Pit[]>(cacheKey, TTL.ENRICHED_RACE, () =>
    openF1Fetch<OpenF1Pit>('/pit', { session_key: sessionKey })
  );
}

export async function getOpenF1TeamRadio(sessionKey: number, driverNumber?: number): Promise<OpenF1TeamRadio[]> {
  const cacheKey = driverNumber
    ? `f1:openf1:team_radio:${sessionKey}:${driverNumber}`
    : `f1:openf1:team_radio:${sessionKey}:all`;

  return cachedFetch<OpenF1TeamRadio[]>(cacheKey, TTL.ENRICHED_RACE, () =>
    openF1Fetch<OpenF1TeamRadio>('/team_radio', { session_key: sessionKey, driver_number: driverNumber })
  );
}

// ── Parts shared by the full race dataset and the highlights ─────────────────

/** Radio and laps can appear after the results. Later than this nothing more is expected. */
const LATE_DATA_WINDOW_MS = CACHE_TTL.ONE_WEEK * 1000;

function canStillGetData(raceStart: string): boolean {
  // Written so that an unreadable date counts as recent
  return !(Date.now() - Date.parse(raceStart) > LATE_DATA_WINDOW_MS);
}

/** By the schedule, because OpenF1 may not list the race yet. */
async function isRecentRace(season: string | number, round: string | number): Promise<boolean> {
  const year = Number(season);
  // Without numbers there is no such race
  if (Number.isNaN(year) || Number.isNaN(Number(round))) return false;
  // Spares a request for every finished season
  if (year < new Date(Date.now() - LATE_DATA_WINDOW_MS).getUTCFullYear()) return false;
  const race = (await getRaceSchedule(year)).find((r) => Number(r.round) === Number(round));
  return race !== undefined && canStillGetData(raceStart(race));
}

/** Whether laps or radio are missing from an answer of getRaceSessionData and can still appear. */
export async function canRaceDataGrow(
  season: string | number,
  round: string | number,
  data: RaceSessionData | null
): Promise<boolean> {
  if (data && data.laps.length > 0 && data.teamRadio.length > 0) return false;
  // Unknown counts as recent: the answer is then kept for minutes instead of a day
  return isRecentRace(season, round).catch(() => true);
}

/**
 * Whether OpenF1 has both laps and radio of a race. Asks for two small lists instead of loading megabytes to find out.
 */
export async function hasLapsAndRadio(season: string, round: string): Promise<boolean> {
  const session = await resolveSessionKey(season, round, 'Race');
  if (!session) return false;
  const params = { session_key: session.sessionKey };
  const [laps, radio] = await allParts([
    openF1Fetch<OpenF1Lap>('/laps', { ...params, lap_number: 1 }),
    openF1Fetch<OpenF1TeamRadio>('/team_radio', params),
  ]);
  return laps.length > 0 && radio.length > 0;
}

function getResults(race: RaceResult | Race | null): RaceResultEntry[] | undefined {
  return race && 'Results' in race && race.Results?.length ? race.Results : undefined;
}

/** Maps the raw OpenF1 lists and picks the curated race highlights (Safety Cars, Box Calls, DNFs, Victory). */
function mapRaceParts(raw: {
  raceControl: OpenF1RaceControl[];
  laps: OpenF1Lap[];
  pits: OpenF1Pit[];
  radio: OpenF1TeamRadio[];
  openF1Drivers: OpenF1Driver[];
  driverMap: Map<number, string>;
  results: RaceResultEntry[] | undefined;
}) {
  const { openF1Drivers, driverMap, results } = raw;
  const raceControlEvents: RaceEvent[] = mapRaceControlEvents(raw.raceControl, raw.laps);
  const laps: LapSectorTiming[] = mapLapSectorTimings(raw.laps, driverMap);
  const pitStops: PitStopDetail[] = mapPitStops(raw.pits, driverMap);
  const teamRadio: TeamRadioClip[] = mapTeamRadio(raw.radio, driverMap);
  const highlights: RaceHighlight[] = correlateRaceHighlights({
    teamRadio,
    raceControlEvents,
    pitStops,
    laps,
    openF1Drivers,
    driverMap,
    results,
  });
  return { raceControlEvents, laps, pitStops, teamRadio, highlights };
}

// ── Race Session Data Orchestrator ───────────────────────────────────────────

/**
 * Returns complete race session dataset (stints, race control, weather, laps, pits, radio)
 * for a completed Grand Prix (2023+).
 * Returns null if before 2023 or session cannot be resolved.
 */
export async function getRaceSessionData(
  season: string | number,
  round: string | number
): Promise<RaceSessionData | null> {
  const s = String(season);
  const r = String(round);
  const year = parseInt(s, 10);

  // OpenF1 only covers 2023 onwards
  if (isNaN(year) || year < 2023) {
    return null;
  }

  const cacheKey = `f1:openf1:session_data:v15:${s}:${r}`;

  const cached = await cache.get<RaceSessionData | NegativeCacheSentinel>(cacheKey);
  if (cached !== null && cached !== undefined) {
    if (isNegativeCacheSentinel(cached)) return null;
    return cached as RaceSessionData;
  }

  const flight = inFlightKey(cacheKey);
  const existing = inFlight.get(flight);
  if (existing) {
    return existing as Promise<RaceSessionData | null>;
  }

  const store = guardWrite(cacheKey);
  const promise = (async () => {
    // 1. Resolve OpenF1 session_key
    const sessionMeta = await resolveSessionKey(s, r, 'Race');
    if (!sessionMeta) {
      const sentinel: NegativeCacheSentinel = { __negativeCache: true };
      await store(() => cache.set(cacheKey, sentinel, TTL.NEGATIVE_CACHE));
      return null;
    }

    const { sessionKey, meetingKey } = sessionMeta;

    // 2. Bounded Jolpica results fetch with 3.5s deadline so slow requests don't block session loading.
    //    Nobody waits for background work, and it needs the results.
    let jolpicaTimeout: NodeJS.Timeout | undefined;
    const boundedJolpica = isBackground() ? getRaceResult(s, r) : Promise.race([
      getRaceResult(s, r).catch(() => null),
      new Promise<null>((resolve) => {
        jolpicaTimeout = setTimeout(() => resolve(null), 3500);
      }),
    ]).finally(() => {
      if (jolpicaTimeout) clearTimeout(jolpicaTimeout);
    });

    const failedParts: unknown[] = [];
    const orElse = <T>(part: Promise<T>, fallback: T): Promise<T> =>
      part.catch((err: unknown) => {
        failedParts.push(err);
        return fallback;
      });

    // Fetch raw OpenF1 data and bounded Jolpica results in parallel via throttled queue
    const [
      openF1Drivers,
      rawStints,
      rawRaceControl,
      rawWeather,
      rawLaps,
      rawPits,
      rawRadio,
      jolpicaResult,
    ] = await allParts([
      orElse(getOpenF1Drivers(sessionKey).then(requireDrivers), []),
      orElse(getOpenF1Stints(sessionKey), []),
      orElse(getOpenF1RaceControlEvents(sessionKey), []),
      orElse(getOpenF1Weather(sessionKey), []),
      orElse(getOpenF1Laps(sessionKey), []),
      orElse(getOpenF1Pit(sessionKey), []),
      orElse(getOpenF1TeamRadio(sessionKey), []),
      boundedJolpica,
    ]);

    const results = getResults(jolpicaResult);
    const hasResults = results !== undefined;

    // A finished race is stored for a day, so a missing part is an error. The parts that loaded stay cached for the retry.
    const isFinished = hasResults || Number(s) < new Date().getFullYear();
    if ((isFinished || isBackground()) && failedParts.length > 0) throw failedParts[0];

    // 3. Map all data via pure transformation mappers
    const driverMap = recordToMap(mapDriverNumbers(openF1Drivers));
    const stints: TireStint[] = mapStints(rawStints, driverMap);
    const weather: WeatherSnapshot[] = mapWeather(rawWeather);
    const { raceControlEvents, laps, pitStops, teamRadio, highlights } = mapRaceParts({
      raceControl: rawRaceControl,
      laps: rawLaps,
      pits: rawPits,
      radio: rawRadio,
      openF1Drivers,
      driverMap,
      results,
    });

    const sessionData: RaceSessionData = {
      sessionKey,
      meetingKey,
      season: s,
      round: r,
      stints,
      raceControlEvents,
      weather,
      laps,
      pitStops,
      teamRadio,
      highlights,
      isComplete: hasResults,
    };

    // 4. Only cache when results are successfully populated, and long-term when no more data is expected
    if (hasResults) {
      const mayGrow = (laps.length === 0 || teamRadio.length === 0) && canStillGetData(sessionMeta.dateStart);
      await store(() => cache.set(cacheKey, sessionData, mayGrow ? TTL.NEGATIVE_CACHE : TTL.ENRICHED_RACE));
    }

    return sessionData;
  })().finally(() => {
    inFlight.delete(flight);
  });

  inFlight.set(flight, promise);
  return promise;
}

// ── Race Highlights ──────────────────────────────────────────────────────────

export interface RaceHighlights {
  highlights: RaceHighlight[];
  /** False while the results are missing, or while missing radio or laps can still appear. */
  isComplete: boolean;
}

/**
 * Returns only the radio highlights of a race (2023+). The raw lists behind them are megabytes, so they are
 * requested directly and only the result is stored. Any part that fails to load makes the call fail.
 * Returns null when OpenF1 does not cover the race.
 */
export async function getRaceHighlights(
  season: string | number,
  round: string | number
): Promise<RaceHighlights | null> {
  const year = parseInt(String(season), 10);
  const rNum = parseInt(String(round), 10);
  if (isNaN(year) || year < 2023 || isNaN(rNum)) return null;

  const cacheKey = `f1:openf1:highlights:v1:${year}:${rNum}`;
  // Known only after loading. Without a lifetime nothing is stored.
  let ttlSeconds: number | undefined;

  return cachedFetch<RaceHighlights | null>(cacheKey, () => ttlSeconds, async () => {
    const session = await resolveSessionKey(year, rNum, 'Race');
    if (!session) {
      // OpenF1 can list a race later than its results appear, which must not look like a race without data
      return (await isRecentRace(year, rNum)) ? { highlights: [], isComplete: false } : null;
    }

    // First, because without results the answer is not final whatever the telemetry holds
    const results = getResults(await getRaceResult(year, rNum));
    if (!results) return { highlights: [], isComplete: false };

    const params = { session_key: session.sessionKey };
    const [openF1Drivers, raceControl, laps, pits, radio] = await allParts([
      openF1Fetch<OpenF1Driver>('/drivers', params).then(requireDrivers),
      openF1Fetch<OpenF1RaceControl>('/race_control', params),
      openF1Fetch<OpenF1Lap>('/laps', params),
      openF1Fetch<OpenF1Pit>('/pit', params),
      openF1Fetch<OpenF1TeamRadio>('/team_radio', params),
    ]);
    const driverMap = recordToMap(mapDriverNumbers(openF1Drivers));
    const { highlights } = mapRaceParts({ raceControl, laps, pits, radio, openF1Drivers, driverMap, results });

    // Without laps every message would say lap 1, and clips from before the race would not be filtered out
    const isRecent = canStillGetData(session.dateStart);
    const isComplete = !isRecent || (highlights.length > 0 && laps.length > 0);
    if (!isComplete) ttlSeconds = TTL.NEGATIVE_CACHE;
    else ttlSeconds = highlights.length > 0 && !isRecent ? TTL.FINAL_HIGHLIGHTS : TTL.ENRICHED_RACE;
    return { highlights, isComplete };
  });
}
