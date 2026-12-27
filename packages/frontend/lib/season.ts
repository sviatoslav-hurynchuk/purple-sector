import { getDriverStandings, getRaceSchedule } from '@/lib/api';
import { firstParam, parseYear, type QueryParam } from '@/lib/utils';

/** Formula 1 seasons start in March (0-based month). */
const FIRST_RACE_MONTH = 2;

function isExplicit(season: QueryParam): boolean {
  return /^\d+$/.test(firstParam(season)?.trim() ?? '');
}

/** Returns null when the backend cannot say whether this year has data. */
async function latestSeasonWith(load: (season: number) => Promise<unknown[]>): Promise<number | null> {
  const year = new Date().getFullYear();
  try {
    return (await load(year)).length > 0 ? year : year - 1;
  } catch {
    return null;
  }
}

/**
 * Season for pages built on results. Without a valid choice by the visitor, last season stays on
 * screen until the new one has standings, so these pages are never empty over the winter.
 */
export async function resolveResultsSeason(season?: QueryParam): Promise<number> {
  if (isExplicit(season)) return parseYear(season);
  const now = new Date();
  const likelySeason = now.getMonth() < FIRST_RACE_MONTH ? now.getFullYear() - 1 : now.getFullYear();
  return (await latestSeasonWith((year) => getDriverStandings(year))) ?? likelySeason;
}

/**
 * Season for the calendar and its races. Without a valid choice by the visitor, the new calendar
 * opens as soon as it is published.
 */
export async function resolveCalendarSeason(season?: QueryParam): Promise<number> {
  if (isExplicit(season)) return parseYear(season);
  return (await latestSeasonWith(getRaceSchedule)) ?? new Date().getFullYear();
}
