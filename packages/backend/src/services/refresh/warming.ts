/** Opens the main pages after a deploy of the site, because Vercel then drops every stored page. */

import { readNextRace, readRace, readSchedule } from '../../routes/races';
import { readDriverStandings } from '../../routes/standings';
import { getCurrentSeason } from '../../utils/season';
import { BackgroundPausedError } from '../background';
import { cache } from '../cache';
import { getSeasonHeadToHead } from '../head-to-head';
import { currentProfiles, getSeasonConstructors, type RaceResult } from '../jolpica';
import { getRaceHighlights } from '../openf1';
import { getSeasonReliability } from '../reliability';
import { logFailure } from './failure';
import { bothForms, corePaths, openPages, siteVersion } from './site';
import { hasSpareRequests, keepReserve, load, loadProfile, loadStandings } from './stages';
import { saveState, type RefreshState } from './state';

/** Later in a run no page is started, so that the run ends before the next one is due. */
const START_PAGES_FOR_MS = 8 * 60_000;
/** A restart opens at most this many pages again. Each save is a Redis command. */
const PAGES_PER_SAVE = 10;
/** After this many failures in a row the source or the site is probably down, and going on would skip every page. */
const MAX_FAILURES_IN_A_ROW = 3;

// ── The pages ────────────────────────────────────────────────────────────────

const previousOf = (season: string) => String(Number(season) - 1);

/**
 * The most visited pages first. Profiles are named like in the state. Laps and pit stops are left out, because their
 * data is megabytes per race.
 */
export function warmingPaths(
  currentSeason: string,
  currentRounds: string[],
  previousRounds: string[],
  profiles: string[]
): string[] {
  const previous = previousOf(currentSeason);
  const race = (round: string) => `/calendar/${round}`;
  // Until the new calendar is published, the addresses without a season show the last one
  const isPublished = currentRounds.length > 0;
  return [
    ...corePaths(currentSeason, []),
    ...corePaths(previous, []).filter((path) => path.startsWith(`/${previous}/`)),
    ...currentRounds.flatMap((round) => bothForms(currentSeason, race(round))),
    ...previousRounds.flatMap((round) => (isPublished ? [`/${previous}${race(round)}`] : bothForms(previous, race(round)))),
    ...profiles.map((name) => name.replace(/^driver:/, '/drivers/').replace(/^team:/, '/constructors/')),
  ];
}

async function currentPaths(): Promise<{ paths: string[]; hasProfiles: boolean }> {
  const season = getCurrentSeason();
  const roundsOf = async (year: string) => (await load(() => readSchedule(year))).data.map(({ round }) => round);
  const current = await roundsOf(season);
  const previous = await roundsOf(previousOf(season));
  // Profiles are last in the list, so the places of the other pages stay the same without them
  const profiles = await load(currentProfiles).catch((err: unknown) => logFailure('List of profiles', err));
  const paths = warmingPaths(season, current, previous, [
    ...(profiles?.drivers ?? []).map((id) => `driver:${id}`),
    ...(profiles?.teams ?? []).map((id) => `team:${id}`),
  ]);
  return { paths, hasProfiles: !!profiles };
}

// ── Their data ───────────────────────────────────────────────────────────────

/**
 * Loads all that the site asks for while it builds the page. What is missing here would be requested by the site as a
 * visitor, outside of the budget.
 */
async function loadPageData(path: string): Promise<void> {
  const [, season, page, id] = /^(?:\/(\d{4}))?\/([a-z-]*)(?:\/(.+))?$/.exec(path) ?? [];
  if (page === 'drivers') return loadProfilePage('driver', id);
  if (page === 'constructors' && id) return loadProfilePage('team', id);
  if (page === 'calendar') return loadCalendarPage(season, id);
  return loadResultsPage(page, season ?? (await seasonWithStandings()));
}

/** Season of the results pages without a season in the address: the last one until the new one has standings. */
async function seasonWithStandings(): Promise<string> {
  const season = getCurrentSeason();
  const { data } = await readDriverStandings(season);
  return data.standings.length > 0 ? season : previousOf(season);
}

async function loadProfilePage(kind: 'driver' | 'team', id: string): Promise<void> {
  await loadProfile({ kind, id });
  if (kind === 'team') await loadStandings(await seasonWithStandings());
  // The site asks whether the profile is current. Last, because these standings can expire after a minute.
  await currentProfiles();
}

async function loadCalendarPage(givenSeason: string | undefined, round: string | undefined): Promise<void> {
  let season = givenSeason ?? getCurrentSeason();
  if (!givenSeason || !round) {
    const { data } = await readSchedule(season);
    if (!givenSeason && data.length === 0) {
      season = previousOf(season);
      await readSchedule(season);
    }
  }
  if (!round) return;
  const race: RaceResult | null = (await readRace(season, round)).data;
  if (!race) throw new Error('Jolpica has no such race.');
  // The site asks for highlights only when there are results
  if (race.Results?.length) await getRaceHighlights(season, round);
}

async function loadResultsPage(page: string, season: string): Promise<void> {
  if (page === 'head-to-head') return void (await getSeasonHeadToHead(season));
  if (page === 'reliability') return void (await getSeasonReliability(season));

  // The others show both standings
  await loadStandings(season);
  if (page === 'constructors') await getSeasonConstructors(season);
  if (page === 'standings') await readSchedule(season);
  if (page === '' && !(await readNextRace()).data) {
    // Then the home page sums up the season with its last race
    const lastRace = (await readSchedule(season)).data.at(-1);
    if (lastRace) await readRace(season, lastRace.round);
  }
}

// ── The step ─────────────────────────────────────────────────────────────────

/**
 * Opens the next pages if the site has a new version, and returns the state to remember. Has to run as background
 * work, but not in a fresh context: only missing data is loaded. The version is asked for when it is not given.
 */
export function warmStep(state: RefreshState, now: number, version?: string): Promise<RefreshState> {
  return keepReserve(() => warm(state, now, version));
}

async function warm(state: RefreshState, now: number, version?: string): Promise<RefreshState> {
  let { warming } = state;
  try {
    if (!hasSpareRequests()) return state;
    const newVersion = version ?? (await siteVersion());
    if (warming?.version !== newVersion) warming = { version: newVersion, next: 0 };
    if (warming.isComplete) return state;

    const { paths, hasProfiles } = await currentPaths();
    console.log(`[Refresh] Opens the pages of a new site version, ${warming.next} of ${paths.length} done.`);
    let failures = 0;
    while (warming.next < paths.length) {
      if (!hasSpareRequests() || Date.now() - now >= START_PAGES_FOR_MS) break;
      const path = paths[warming.next];
      try {
        await load(() => loadPageData(path));
        const failed = await openPages([path]);
        failures = failed.length > 0 ? failures + 1 : 0;
      } catch (err) {
        // Without Redis every page would fail, although nothing is wrong with them
        if (!cache.isConnected()) throw err;
        logFailure(`Data of ${path}`, err);
        failures++;
      }
      // Also after a failure: the page is left to its first visitor and does not hold up the others
      warming = { ...warming, next: warming.next + 1 };
      if (warming.next % PAGES_PER_SAVE === 0) await saveState({ ...state, warming });
      if (failures === MAX_FAILURES_IN_A_ROW) break;
    }
    if (hasProfiles && warming.next >= paths.length) warming = { ...warming, isComplete: true };
  } catch (err) {
    if (err instanceof BackgroundPausedError) console.log(`[Refresh] Warming continues in a later run. ${err.message}`);
    else console.warn('[Refresh] Warming stopped:', err instanceof Error ? err.message : err);
  }
  return warming === state.warming ? state : { ...state, warming };
}
