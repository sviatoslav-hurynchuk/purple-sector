import { expect, test } from 'vitest';
import { buildSeasonRecap } from '@/lib/season-recap';
import type { ConstructorStanding, DriverStanding, Race, RaceResult } from '@/types/f1';

const RACES = [1, 2, 3].map((round) => ({ season: '2026', round: String(round) }) as Race);

const driver = (familyName: string, points: string, wins: number, teams: string[] = []) =>
  ({
    points,
    wins: String(wins),
    Driver: { familyName },
    Constructors: teams.map((constructorId) => ({ constructorId })),
  }) as unknown as DriverStanding;
const team = (name: string, points: string, wins: number) =>
  ({
    points,
    wins: String(wins),
    Constructor: { name, constructorId: name.toLowerCase() },
  }) as unknown as ConstructorStanding;

const FINALE = {
  ...RACES[2],
  Results: [
    { position: '2', Driver: { familyName: 'Piastri' } },
    { position: '1', Driver: { familyName: 'Verstappen' } },
  ],
} as unknown as RaceResult;

const input = (changes = {}) => ({
  races: RACES,
  driverStandings: [driver('Antonelli', '442', 2), driver('Verstappen', '341', 1)],
  constructorStandings: [team('Mercedes', '736', 2), team('Red Bull', '485', 1)],
  finale: FINALE,
  ...changes,
});

test('sums up a finished season', () => {
  const recap = buildSeasonRecap(input());
  expect(recap?.champion.Driver.familyName).toBe('Antonelli');
  expect(recap?.runnerUp?.Driver.familyName).toBe('Verstappen');
  expect(recap?.margin).toBe(101);
  expect(recap?.constructorChampion?.Constructor.name).toBe('Mercedes');
  expect(recap?.finaleWinner?.Driver.familyName).toBe('Verstappen');
  expect(recap?.raceCount).toBe(3);
});

test('shows nothing while the standings miss the last race, even if the title is decided', () => {
  const leader = { ...driver('Antonelli', '442', 2), isClinchedChampion: true };
  expect(buildSeasonRecap(input({ driverStandings: [leader, driver('Verstappen', '341', 0)] }))).toBeNull();
});

test('leaves out the constructors title while their standings miss the last race', () => {
  const recap = buildSeasonRecap(input({ constructorStandings: [team('Mercedes', '736', 2)] }));
  expect(recap?.champion.Driver.familyName).toBe('Antonelli');
  expect(recap?.constructorChampion).toBeUndefined();
  expect(recap?.constructorDrivers).toEqual([]);
});

test('shows nothing without standings or a schedule', () => {
  expect(buildSeasonRecap(input({ driverStandings: [] }))).toBeNull();
  expect(buildSeasonRecap(input({ races: [] }))).toBeNull();
  expect(buildSeasonRecap(input({ races: [], driverStandings: [] }))).toBeNull();
});

test('lists the two best drivers who ended the season in the champion team', () => {
  const recap = buildSeasonRecap(
    input({
      driverStandings: [
        driver('Antonelli', '442', 2, ['mercedes']),
        driver('Verstappen', '341', 1, ['red_bull']),
        driver('Left Mercedes', '300', 0, ['mercedes', 'ferrari']),
        driver('Russell', '294', 0, ['mercedes']),
        driver('Reserve', '2', 0, ['mercedes']),
      ],
    })
  );
  expect(recap?.constructorDrivers.map((standing) => standing.Driver.familyName)).toEqual(['Antonelli', 'Russell']);
});

test('keeps half points in the margin', () => {
  const recap = buildSeasonRecap(input({ driverStandings: [driver('Lauda', '72', 2), driver('Prost', '71.5', 1)] }));
  expect(recap?.margin).toBe(0.5);
});

test('still works when the detail of the last race is unavailable', () => {
  const recap = buildSeasonRecap(input({ finale: null }));
  expect(recap?.champion.Driver.familyName).toBe('Antonelli');
  expect(recap?.finaleWinner).toBeUndefined();
});
