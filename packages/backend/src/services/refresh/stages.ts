import { readRaceSession } from '../../routes/openf1';
import { readLaps, readNextRace, readPitStops, readRace, readSchedule } from '../../routes/races';
import { isTitleUnknown, readConstructorStandings, readDriverStandings } from '../../routes/standings';
import type { Race, SeasonReliabilityResponse } from '../../types/f1';
import { getCurrentSeason } from '../../utils/season';
import {
  allowOlderValues,
  allParts,
  backgroundRequestCount,
  BackgroundPausedError,
  backgroundRequestsLeft,
  runInBackground,
} from '../background';
import { cache } from '../cache';
import { getSeasonHeadToHead } from '../head-to-head';
import {
  currentProfiles,
  getConstructorProfile,
  getConstructorStandings,
  getDriverProfile,
  getDriverStandings,
  getSeasonConstructors,
  getSeasonDrivers,
  getSeasonQualifying,
  getSeasonResults,
  type RaceResult,
} from '../jolpica';
import { getRaceHighlights } from '../openf1';
import { dropReliabilityHistories, getSeasonReliability } from '../reliability';
import type { Findings, FoundDetails } from './detection';
import { logFailure } from './failure';
import { checkSeasonLists } from './season-lists';
import { detailsKey, raceEndedAt, RESULT_SESSIONS, SESSION_RESULTS, sessionKey } from './sessions';
import { corePaths, detailsPaths, MARK_DELAY_MS, markOutdated, openPages, type RefreshScope } from './site';
import { contentHash, RETRY_MS, type DetailsState, type ProfilesState, type RefreshState } from './state';

/** The site accepts no more in one call. */
const MAX_ROUNDS = 3;
const MAX_PROFILES = 3;
/** With more failures than this the source is probably down, and going on would only use up the budget. */
const MAX_FAILED_PROFILES = 2;
/**
 * Profiles and the warming need more than an hour of the budget. They leave this much for the checks, one core stage
 * and the details of a race, so that the next results do not wait until the hour is over.
 */
const RESERVED_REQUESTS = 80;
/** One look at the standings is shorter than their minute, so the second or third normally finds them all. */
const MAX_LOOKS_AT_STANDINGS = 3;
/** Each attempt of the core stage costs about 26 requests, and details and profiles need the hour too. */
const CORE_RETRY_MS = 30 * 60_000;
const DAY_MS = 86_400_000;
/**
 * Later in a run nothing that can wait is started, so that the run normally ends before the next one is due in 10
 * minutes. With many visitors or a slow site it can take longer. Then one call of the cron job is dropped.
 */
const START_WORK_FOR_MS = 8 * 60_000;

// ── Shared by the stages ─────────────────────────────────────────────────────

/**
 * Runs one small part of a stage. A value that did not reach Redis is only in the memory of this process, while
 * Redis can still hold the old one, so the stage must not go on to mark pages.
 */
export async function load<T>(read: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  const value = await read();
  if (!cache.isConnected(startedAt)) throw new Error('Redis is not connected, so the new data is not stored.');
  return value;
}

/**
 * The backend already has the new data. The site learns about it and builds the pages again. What is short-lived can
 * be loaded right before that.
 */
async function renewPages(
  target: RefreshScope,
  paths: string[],
  beforeOpening: () => Promise<void> = async () => {}
): Promise<void> {
  await markOutdated(target);
  await new Promise((resolve) => setTimeout(resolve, MARK_DELAY_MS));
  await beforeOpening();
  await openPages(paths);
}

// ── Core ─────────────────────────────────────────────────────────────────────

/** Rounds whose race pages the core stage renews, or null when there is no reason to run it. */
export function planCore(state: RefreshState, findings: Findings, now: number): string[] | null {
  const isDaily = isDailyDue(state, now);
  const changes = changesIn(state, findings);
  if (!isDaily && Object.keys(changes).length === 0) return null;

  const rounds = findings.sessions.filter(({ key }) => changes[key]).map(({ round }) => round);
  // The standings after that round have a copy of their own
  if (changes.standings && findings.standings?.round) rounds.push(findings.standings.round);
  if (isDaily) {
    const hasEnded = (race: Race) => (raceEndedAt(race) ?? Infinity) <= now;
    const latest = findings.races.filter(hasEnded).at(-1);
    const upcoming = findings.races.find((race) => !hasEnded(race));
    for (const race of [latest, upcoming]) if (race) rounds.push(race.round);
  }
  return [...new Set(rounds)].slice(0, MAX_ROUNDS);
}

/** Hashes that differ from what was sent last, by session, and of the standings. */
function changesIn(state: RefreshState, { sessions, standings }: Findings): Record<string, string> {
  const changes: Record<string, string> = {};
  for (const { key, hash } of sessions) if (hash && hash !== state.sessions[key]?.hash) changes[key] = hash;
  if (standings && standings.hash !== state.standings) changes.standings = standings.hash;
  return changes;
}

/** The next run tries again after one failure. After more it has to wait, but not with results it has not tried yet. */
export function isCoreWaiting({ core, ...state }: RefreshState, findings: Findings, now: number): boolean {
  if (!core || core.failures < 2 || now - core.failedAt >= CORE_RETRY_MS) return false;
  return Object.entries(changesIn(state, findings)).every(([key, hash]) => core.seen[key] === hash);
}

export function rememberFailedCore(state: RefreshState, findings: Findings, now: number): RefreshState {
  // Together with earlier ones, because a check does not always get to every session
  const seen = { ...state.core?.seen, ...changesIn(state, findings) };
  return { ...state, core: { failures: (state.core?.failures ?? 0) + 1, failedAt: now, seen } };
}

function isDailyDue({ dailyAt }: RefreshState, now: number): boolean {
  return dailyAt === undefined || now - dailyAt >= DAY_MS;
}

/** Returns the state to remember. Throws without marking anything if a part of the data fails to load. */
export async function refreshCore(
  state: RefreshState,
  findings: Findings,
  season: string,
  rounds: string[],
  now: number
): Promise<RefreshState> {
  console.log(`[Refresh] Core data of ${season}, rounds: ${rounds.join(', ') || 'none'}.`);
  const loaded = await loadCore(season, rounds);
  await renewPages({ scope: 'core', season, rounds }, corePaths(season, rounds));
  // Without sessions to check nobody asked for the standings. Otherwise a difference means that they changed during the
  // run, perhaps after a round that was not loaded, so the next run has to find that change.
  const isAsSeen = findings.standings ? findings.standings.hash === loaded.standings : findings.sessions.length === 0;
  return {
    ...rememberSessions(state, findings, now, loaded.sessions),
    standings: isAsSeen ? loaded.standings : state.standings,
    dailyAt: isDailyDue(state, now) ? now : state.dailyAt,
    core: undefined,
  };
}

/**
 * What was loaded counts, not what the check has seen, because the pages were built from it. Sessions that changed but
 * were not loaded stay as they are, so that the next run finds the change again.
 */
export function rememberSessions(
  state: RefreshState,
  findings: Findings,
  now: number,
  loaded: Map<string, string> = new Map()
): RefreshState {
  const { recentKeys } = findings;
  const sessions = Object.fromEntries(Object.entries(state.sessions).filter(([key]) => recentKeys.has(key)));
  for (const { key, hash } of findings.sessions) {
    const known = sessions[key]?.hash;
    if (!hash || hash === known) sessions[key] = { hash: known, checkedAt: now };
  }
  for (const [key, hash] of loaded) if (recentKeys.has(key)) sessions[key] = { hash, checkedAt: now };
  const details = Object.fromEntries(
    Object.entries(state.details)
      .filter(([key]) => recentKeys.has(`${key}:race`))
      .map(([key, entry]) => {
        // The laps hold the finishing positions, the highlights name the winner and the retirements. A state without the hash of their results is compared with the last one.
        const results = loaded.get(`${key}:race`);
        const before = entry.lapsResults ?? state.sessions[`${key}:race`]?.hash;
        const isCorrected = (entry.laps || entry.openF1) && results !== undefined && before !== undefined && results !== before;
        // Due at once and not with the next daily check. Earlier failures have nothing to do with it.
        return [key, isCorrected ? { laps: false, pitStops: entry.pitStops, openF1: false, checkedAt: 0 } : entry];
      })
  );
  return { ...state, sessions, details };
}

/**
 * Loads what the core pages show, in small steps, because visitors share the queue.
 * Returns hashes in the form of the detection. The data behind them is loaded first: what changes after that is found
 * by the next run, while pages built from older data than the hash would stay as they are. Of the rest, what expires
 * first is loaded last.
 */
async function loadCore(season: string, rounds: string[]): Promise<{ standings: string; sessions: Map<string, string> }> {
  await load(() => readSchedule(season));

  // Hashed before the title status is known, which adds a mark to the leader
  const drivers = await load(() => getDriverStandings(season));
  const constructors = await load(() => getConstructorStandings(season));
  const standings = contentHash([drivers, constructors]);
  const sessions = new Map<string, string>();
  const races: RaceResult[] = [];
  for (const round of rounds) {
    const { data } = await load(() => readRace(season, round));
    if (!data) throw new Error(`Round ${round} is in the schedule, but Jolpica has no such race.`);
    const race: RaceResult = data;
    races.push(race);
    for (const session of RESULT_SESSIONS) {
      const results = race[SESSION_RESULTS[session].field];
      if (results?.length) sessions.set(sessionKey(season, round, session), contentHash(results));
    }
  }

  const reliability = await loadComparisons(season, races);
  await load(() => getSeasonDrivers(season));
  const teams = await load(() => getSeasonConstructors(season));
  await load(() =>
    dropReliabilityHistories(season, [...reliability.constructors, ...teams].map((team) => team.constructorId))
  );

  for (const round of rounds) await loadStandings(season, round);
  await loadStandings(season);
  await load(readNextRace);

  // Until the first standings the addresses without a season show the last one. It is finished, so copies are fine.
  if (drivers.length === 0 || constructors.length === 0) {
    await allowOlderValues(() => loadFinishedSeason(String(Number(season) - 1)));
  }
  return { standings, sessions };
}

/**
 * Both need all results of the season: up to six requests. The lists are loaded here and given to both, so that they
 * are checked before anything is built from them, and the check costs no requests.
 */
async function loadComparisons(season: string, races: RaceResult[]): Promise<SeasonReliabilityResponse> {
  const results = await load(() => getSeasonResults(season));
  const qualifying = await load(() => getSeasonQualifying(season));
  const lists = { results, qualifying };
  checkSeasonLists(lists, races);
  const [, reliability] = await load(() =>
    allParts([getSeasonHeadToHead(season, lists), getSeasonReliability(season, lists)])
  );
  return reliability;
}

export async function loadStandings(season: string, round?: string): Promise<void> {
  const drivers = await load(() => readDriverStandings(season, round));
  const constructors = await load(() => readConstructorStandings(season, round));
  if (isTitleUnknown(drivers.data) || isTitleUnknown(constructors.data)) {
    throw new Error(`The title status of ${season} is unknown.`);
  }
}

async function loadFinishedSeason(season: string): Promise<void> {
  const { data: races } = await load(() => readSchedule(season));
  // Together, because both need all results of the season, which they then share
  await load(() => allParts([getSeasonHeadToHead(season), getSeasonReliability(season)]));
  await load(() => getSeasonConstructors(season));
  await loadStandings(season);
  // The home page sums up the season with its last race when no next race is known
  const lastRace = races.at(-1);
  if (lastRace) await load(() => readRace(season, lastRace.round));
}

// ── Details ──────────────────────────────────────────────────────────────────

const NO_DETAILS: DetailsState = { laps: false, pitStops: false, openF1: false, checkedAt: 0 };

export function hasNewDetails(state: RefreshState, found: FoundDetails, season: string): boolean {
  const known = state.details[detailsKey(season, found.round)] ?? NO_DETAILS;
  return (['laps', 'pitStops', 'openF1'] as const).some((part) => found[part] && !known[part]);
}

/** The next run tries again after one failure. After more it has to wait, because an attempt can load megabytes. */
export function rememberFailedDetails(state: RefreshState, round: string, season: string, now: number): RefreshState {
  const key = detailsKey(season, round);
  const known = state.details[key] ?? NO_DETAILS;
  const failures = (known.failures ?? 0) + 1;
  const wait = failures > 1 && { checkedAt: now, failedAt: now };
  return { ...state, details: { ...state.details, [key]: { ...known, failures, ...wait } } };
}

/** Loads only the parts that are new, because the laps of a race are megabytes. */
export async function refreshDetails(
  state: RefreshState,
  found: FoundDetails,
  season: string,
  now: number
): Promise<RefreshState> {
  const { round } = found;
  const key = detailsKey(season, round);
  const known = state.details[key] ?? NO_DETAILS;
  const remember = (openF1: boolean, more: Partial<DetailsState> = {}): RefreshState => ({
    ...state,
    details: {
      ...state.details,
      [key]: {
        laps: found.laps,
        pitStops: found.pitStops,
        openF1,
        checkedAt: found.isAllAsked ? now : known.checkedAt,
        ...(known.lapsResults && { lapsResults: known.lapsResults }),
        ...more,
      },
    },
  });
  const hasNewTiming = (found.laps && !known.laps) || (found.pitStops && !known.pitStops);
  if (!hasNewDetails(state, found, season)) {
    // An unanswered question is no success, so it does not end the wait after failures
    const { failures, failedAt } = known;
    return remember(known.openF1, !found.isAllAsked && failures ? { failures, ...(failedAt && { failedAt }) } : {});
  }

  console.log(`[Refresh] Details of ${season}, round ${round}.`);
  // OpenF1 is an addition to the laps and pit stops, which therefore do not wait for it
  const logOpenF1Failure = (err: unknown) => {
    if (!hasNewTiming) throw err;
    logFailure(`OpenF1 data of round ${round}`, err);
  };
  let openF1 = known.openF1;
  if (found.openF1 && !known.openF1) {
    // First, because clips can be there without giving a highlight, and then the megabytes below are not needed yet
    const highlights = await load(() => getRaceHighlights(season, round)).catch(logOpenF1Failure);
    openF1 = !!highlights?.isComplete;
    if (!hasNewTiming && !openF1) return remember(false);
  }

  // All pages below show the results. The core stage can have failed before it renewed them.
  const race: RaceResult | null = (await load(() => readRace(season, round))).data;
  if (!race?.Results?.length) throw new Error(`Round ${round} has no results.`);
  if (found.laps && !known.laps) {
    const { data } = await load(() => readLaps(season, round));
    if (!data?.laps.length || !data.drivers.length) throw new Error(`The laps of round ${round} are incomplete.`);
  }
  if (found.pitStops && !known.pitStops) {
    const { data } = await load(() => readPitStops(season, round));
    if (!data?.length) throw new Error(`The pit stops of round ${round} are missing.`);
  }

  // The first time also without radio: visitors can have stored a part of the laps while the race was on
  const isFirst = !known.laps && !known.pitStops;
  if (!known.openF1 && (openF1 || isFirst)) {
    try {
      const { data } = await load(() => readRaceSession(season, round));
      if (openF1 && !data?.isComplete) throw new Error(`The OpenF1 data of round ${round} is incomplete.`);
    } catch (err) {
      openF1 = false;
      logOpenF1Failure(err);
    }
  }
  if (!cache.isConnected()) throw new Error('Redis is not connected, so the new data is not stored.');
  await renewPages({ scope: 'details', season, round }, detailsPaths(season, round));
  return remember(openF1, found.laps && !known.laps ? { lapsResults: contentHash(race.Results) } : {});
}

// ── Profiles ─────────────────────────────────────────────────────────────────

interface Profile {
  kind: 'driver' | 'team';
  id: string;
}

const profileKey = ({ kind, id }: Profile) => `${kind}:${id}`;

/** Whether work that can wait may go on. */
export const hasSpareRequests = () => backgroundRequestsLeft() > RESERVED_REQUESTS;

/** Whether a run that began at the given time may start more of the work that can wait. */
export const canStartMore = (runStartedAt: number) =>
  hasSpareRequests() && Date.now() - runStartedAt < START_WORK_FOR_MS;

/**
 * Runs work that can wait. The check above is not enough: one page can need a dozen requests, and stale copies are
 * renewed after their reader has gone on.
 */
export const keepReserve = <T>(work: () => Promise<T>) => runInBackground(work, { reserve: RESERVED_REQUESTS });

export async function loadProfile({ kind, id }: Profile): Promise<void> {
  const profile = await load<{ isIncomplete?: boolean } | null>(() =>
    kind === 'driver' ? getDriverProfile(id) : getConstructorProfile(id)
  );
  if (profile?.isIncomplete) throw new Error('The profile is incomplete.');
}

export const previousOf = (season: string) => String(Number(season) - 1);

/** Season of the results pages without a season in the address: the last one until the new one has standings. */
export async function seasonWithStandings(): Promise<string> {
  const season = getCurrentSeason();
  const { data } = await readDriverStandings(season);
  return data.standings.length > 0 ? season : previousOf(season);
}

/**
 * Loads the standings that the site asks for with every profile: to see whether the profile is current, and on team
 * pages also to show them. Repeated until nothing had to be loaded, because one list can expire while another is on
 * its way. Limited, because a list that cannot be stored would be loaded again and again.
 */
export async function loadProfileStandings(hasTeams: boolean): Promise<void> {
  for (let look = 0; look < MAX_LOOKS_AT_STANDINGS; look++) {
    const requestsBefore = backgroundRequestCount();
    if (hasTeams) await loadStandings(await seasonWithStandings());
    await currentProfiles();
    if (backgroundRequestCount() === requestsBefore) return;
  }
}

/** In the form of the detection. Asks for nothing right after `currentProfiles`, which loads the same lists. */
async function currentStandingsHash(): Promise<string> {
  const season = getCurrentSeason();
  return contentHash([await getDriverStandings(season), await getConstructorStandings(season)]);
}

/** Whether profiles do not match the standings that the core stage sent last, and some of them can be loaded now. */
export function areProfilesDue({ standings, profiles }: RefreshState, now: number): boolean {
  if (standings === undefined || !hasSpareRequests()) return false;
  if (profiles?.standings !== standings) return true;
  return !profiles.isComplete && (profiles.retryAt === undefined || now >= profiles.retryAt);
}

/** Renews the current profiles in batches and saves after each one, so that the next run continues from there. */
export async function refreshProfiles(
  state: RefreshState,
  now: number,
  save: (next: RefreshState) => Promise<void>
): Promise<void> {
  const standings = state.standings;
  if (standings === undefined) return;
  const before = state.profiles?.standings === standings ? state.profiles : undefined;
  const done = [...(before?.done ?? [])];
  let failed = [...(before?.failed ?? [])];
  const saveProfiles = (more: Partial<ProfilesState> = {}) =>
    save({ ...state, profiles: { standings, done, ...(failed.length > 0 && { failed }), ...more } });

  const { drivers, teams } = await keepReserve(() => load(currentProfiles));
  // While the core stage fails, the profiles would show standings that no other page has yet
  if (state.core && (await keepReserve(() => load(currentStandingsHash))) !== standings) return;
  const pending = [
    ...drivers.map((id): Profile => ({ kind: 'driver', id })),
    ...teams.map((id): Profile => ({ kind: 'team', id })),
  ]
    .filter((profile) => !done.includes(profileKey(profile)))
    // Failed ones last, so that a few broken profiles do not hold up the others in every run
    .sort((a, b) => failed.indexOf(profileKey(a)) - failed.indexOf(profileKey(b)));
  console.log(`[Refresh] Profiles: ${pending.length} to renew.`);

  let batch: Profile[] = [];
  const sendBatch = async () => {
    const idsOf = (kind: Profile['kind']) => batch.filter((profile) => profile.kind === kind).map(({ id }) => id);
    const target = { drivers: idsOf('driver'), teams: idsOf('team') };
    const paths = [
      ...target.drivers.map((id) => `/drivers/${id}`),
      ...target.teams.map((id) => `/constructors/${id}`),
    ];
    // Copies are good enough, as for the site
    const loadLists = () => allowOlderValues(() => loadProfileStandings(target.teams.length > 0));
    await renewPages({ scope: 'profiles', ...target }, paths, () =>
      // Not even a pause may stop it here: the pages are marked already, so they are opened and remembered
      keepReserve(loadLists).catch((err: unknown) =>
        console.warn('[Refresh] Standings for profiles not loaded.', err instanceof Error ? err.message : err)
      )
    );
    const sent = batch.map(profileKey);
    done.push(...sent);
    failed = failed.filter((key) => !sent.includes(key));
    batch = [];
    await saveProfiles();
  };

  let failures = 0;
  for (const profile of pending) {
    if (!canStartMore(now)) break;
    try {
      await keepReserve(() => loadProfile(profile));
      batch.push(profile);
    } catch (err) {
      // Only the reserve is left, which is no reason to load the complete profiles of this batch again
      if (err instanceof BackgroundPausedError && backgroundRequestsLeft() > 0) break;
      const key = profileKey(profile);
      logFailure(`Profile ${key}`, err);
      failed = [...failed.filter((other) => other !== key), key];
      await saveProfiles();
      if (++failures > MAX_FAILED_PROFILES) break;
    }
    if (batch.length === MAX_PROFILES) await sendBatch();
  }
  if (batch.length > 0) await sendBatch();

  const left = pending.map(profileKey).filter((key) => !done.includes(key));
  if (left.length === 0) await saveProfiles({ isComplete: true });
  else if (left.every((key) => failed.includes(key))) await saveProfiles({ retryAt: now + RETRY_MS });
}
