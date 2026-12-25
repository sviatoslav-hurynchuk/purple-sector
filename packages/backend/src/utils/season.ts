import { CACHE_TTL } from '../constants/cache';
import type { Race } from '../types/f1';

/**
 * Returns the current calendar year as a 4-digit string (e.g. "2026").
 */
export function getCurrentSeason(): string {
  return new Date().getFullYear().toString();
}

/**
 * Resolves a season parameter, replacing undefined, non-strings, or 'current' with the actual year.
 */
export function resolveCurrentSeason(season?: unknown): string {
  if (typeof season !== 'string' || !season.trim() || season.trim() === 'current') {
    return getCurrentSeason();
  }
  return season.trim();
}

/**
 * Maximum supported calendar year (current year + 1 to account for upcoming schedule releases).
 */
export function getMaxSupportedSeason(): number {
  return new Date().getFullYear() + 1;
}

const ONE_DAY_MS = CACHE_TTL.ONE_DAY * 1000;

/** Keeps weekend TTLs active after lights out while results and standings are being published. */
const POST_RACE_WINDOW_MS = CACHE_TTL.TWELVE_HOURS * 1000;

interface RaceWeekendWindow {
  startMs: number;
  endMs: number;
}

/** Race weekend windows by season, filled whenever a season schedule is loaded. */
const raceCalendars = new Map<string, RaceWeekendWindow[]>();

/**
 * Remembers when the race weekends of a season take place.
 * An empty schedule is ignored, since it means "not published yet" rather than "no races".
 */
export function registerRaceCalendar(season: string, races: Race[]): void {
  const windows = races
    .map((race) => {
      const raceDayMs = Date.parse(`${race.date}T00:00:00Z`);
      const firstDayMs = race.FirstPractice?.date
        ? Date.parse(`${race.FirstPractice.date}T00:00:00Z`)
        : raceDayMs - 2 * ONE_DAY_MS;
      const raceStartMs = race.time ? Date.parse(`${race.date}T${race.time}`) : raceDayMs + ONE_DAY_MS / 2;
      return { startMs: firstDayMs, endMs: raceStartMs + POST_RACE_WINDOW_MS };
    })
    .filter(({ startMs, endMs }) => Number.isFinite(startMs) && Number.isFinite(endMs));

  if (windows.length > 0) {
    raceCalendars.set(season, windows);
  }
}

/** Forgets all registered calendars. */
export function clearRaceCalendars(): void {
  raceCalendars.clear();
}

/**
 * Checks whether the given moment falls within a real Formula 1 race weekend: from the day of the
 * first session (UTC) until 12 hours after the race start. Until the season calendar has been
 * loaded, any Friday, Saturday or Sunday counts, so that live data is never cached for too long.
 */
export function isRaceWeekend(now = new Date()): boolean {
  const windows = raceCalendars.get(String(now.getUTCFullYear()));
  if (windows) {
    const nowMs = now.getTime();
    return windows.some(({ startMs, endMs }) => nowMs >= startMs && nowMs < endMs);
  }

  const day = now.getUTCDay(); // 0 = Sunday, 5 = Friday, 6 = Saturday
  return day === 0 || day === 5 || day === 6;
}

/**
 * Returns dynamic TTL for the next upcoming race (20s on race weekend, 60s mid-week).
 */
export function getNextRaceTTL(): number {
  return isRaceWeekend() ? CACHE_TTL.TWENTY_SECONDS : CACHE_TTL.ONE_MINUTE;
}

/**
 * Returns dynamic TTL for championship standings (60s on race weekend, 5m mid-week).
 */
export function getStandingsTTL(): number {
  return isRaceWeekend() ? CACHE_TTL.ONE_MINUTE : CACHE_TTL.FIVE_MINUTES;
}

/**
 * Returns dynamic TTL for upcoming race sessions (60s on race weekend, 5m mid-week).
 */
export function getUpcomingRaceTTL(): number {
  return isRaceWeekend() ? CACHE_TTL.ONE_MINUTE : CACHE_TTL.FIVE_MINUTES;
}