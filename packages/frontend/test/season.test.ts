import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { resolveCalendarSeason, resolveResultsSeason } from '@/lib/season';

/** Seasons the fake backend knows. A season listed in neither set answers with an empty list. */
let withStandings: number[];
let withSchedule: number[];
let backendDown: boolean;
let requests: string[];

beforeEach(() => {
  withStandings = [2025, 2026];
  withSchedule = [2025, 2026];
  backendDown = false;
  requests = [];
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input);
    requests.push(url.pathname + url.search);
    if (backendDown) return new Response('{}', { status: 500 });
    const schedule = /^\/api\/races\/(\d+)$/.exec(url.pathname);
    if (schedule) return Response.json({ races: withSchedule.includes(Number(schedule[1])) ? [{ round: '1' }] : [] });
    const known = withStandings.includes(Number(url.searchParams.get('season')));
    return Response.json({ standings: known ? [{ position: '1' }] : [] });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const at = (date: string) => vi.setSystemTime(new Date(date));

/** Lets the retries of a failing request run without waiting for them. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(10_000);
  return promise;
}

test('keeps showing last season in January, before the new one has results', async () => {
  at('2027-01-01T12:00:00Z');
  expect(await resolveResultsSeason()).toBe(2026);
});

test('keeps showing last season on the new one\'s first race weekend until standings are published', async () => {
  withSchedule.push(2027);
  at('2027-03-07T18:00:00Z');
  expect(await resolveResultsSeason()).toBe(2026);
});

test('switches to the new season as soon as it has standings', async () => {
  withStandings.push(2027);
  at('2027-03-08T12:00:00Z');
  expect(await resolveResultsSeason()).toBe(2027);
});

test('shows the season that has just ended in December', async () => {
  at('2026-12-27T12:00:00Z');
  expect(await resolveResultsSeason()).toBe(2026);
});

test('honours a season chosen by the visitor without asking the backend', async () => {
  at('2027-01-01T12:00:00Z');
  expect(await resolveResultsSeason('2027')).toBe(2027);
  expect(await resolveResultsSeason('1988')).toBe(1988);
  expect(await resolveCalendarSeason('2027')).toBe(2027);
  expect(requests).toEqual([]);
});

test('treats a season that is not a number as not chosen', async () => {
  at('2027-01-01T12:00:00Z');
  expect(await resolveResultsSeason('current')).toBe(2026);
});

test('opens the new calendar once it is published, while results stay on last season', async () => {
  withSchedule.push(2027);
  at('2027-01-01T12:00:00Z');
  expect(await resolveCalendarSeason()).toBe(2027);
  expect(await resolveResultsSeason()).toBe(2026);
});

test('keeps last season\'s calendar while the new one is not published', async () => {
  at('2027-01-01T12:00:00Z');
  expect(await resolveCalendarSeason()).toBe(2026);
});

test('during an outage picks the results season by date: racing starts in March', async () => {
  backendDown = true;
  at('2027-01-15T12:00:00Z');
  expect(await settle(resolveResultsSeason())).toBe(2026);
  at('2027-06-15T12:00:00Z');
  expect(await settle(resolveResultsSeason())).toBe(2027);
});

test('during an outage does not send race links back to last season', async () => {
  backendDown = true;
  at('2027-02-10T12:00:00Z');
  expect(await settle(resolveCalendarSeason())).toBe(2027);
});

test('uses the first season when the query repeats it', async () => {
  at('2027-01-01T12:00:00Z');
  expect(await resolveResultsSeason(['2024', '2025'])).toBe(2024);
  expect(await resolveCalendarSeason(['2024', '2025'])).toBe(2024);
});
