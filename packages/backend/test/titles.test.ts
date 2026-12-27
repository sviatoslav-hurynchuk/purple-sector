import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, mock, test } from 'node:test';
import express from 'express';
import driversRouter from '../src/routes/drivers';
import standingsRouter from '../src/routes/standings';
import { cache } from '../src/services/cache';
import { getDriverProfile, getConstructorProfile } from '../src/services/jolpica';
import { getConstructorChampionshipStatus, getDriverChampionshipStatus } from '../src/services/jolpica/championship';
import { stubFetch } from './helpers';

let restore = () => {};
let clock: NodeJS.Timeout | undefined;
beforeEach(() => cache.flush('f1:*'));
afterEach(() => {
  restore();
  clearInterval(clock);
  mock.timers.reset();
});
// Always forward and never standing still: the Jolpica queue schedules requests by this clock
const setDate = (iso: string) => {
  mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
  clock = setInterval(() => mock.timers.tick(100), 10);
};

const person = (driverId: string, givenName: string, familyName: string) => ({ driverId, givenName, familyName });
const SENNA = person('senna', 'Ayrton', 'Senna');
const ANTONELLI = person('antonelli', 'Andrea Kimi', 'Antonelli');
const RUSSELL = person('russell', 'George', 'Russell');

const total = (count: number) => ({ MRData: { total: String(count), RaceTable: { Races: [] } } });
const seasons = (...years: string[]) => ({ MRData: { SeasonTable: { Seasons: years.map((season) => ({ season })) } } });
const bio = (driver: object) => ({ MRData: { DriverTable: { Drivers: [driver] } } });
const driverStandings = (round: string, ...rows: [driver: object, points: string][]) => ({
  MRData: {
    StandingsTable: {
      StandingsLists: [
        {
          round,
          DriverStandings: rows.map(([Driver, points], i) => ({
            position: String(i + 1),
            points,
            wins: '8',
            Driver,
            Constructors: [{ constructorId: 'mercedes', name: 'Mercedes' }],
          })),
        },
      ],
    },
  },
});
const schedule = (season: string, rounds: number) => ({
  MRData: {
    RaceTable: {
      Races: Array.from({ length: rounds }, (_, i) => ({ season, round: String(i + 1), date: `${season}-06-0${i + 1}` })),
    },
  },
});

// Public record: 3 titles (1988, 1990, 1991), 41 wins, 23 second and 16 third places, 65 poles
const SENNA_ROUTES: Parameters<typeof stubFetch>[0] = [
  [/formula1\.com/, 404],
  [/drivers\/senna\.json/, bio(SENNA)],
  [/drivers\/senna\/seasons/, seasons('1988', '1989', '1990', '1991')],
  [/1989\/drivers\/senna\/driverStandings/, {
    MRData: { StandingsTable: { StandingsLists: [{ round: '16', DriverStandings: [{ position: '2', points: '60', wins: '6' }] }] } },
  }],
  [/\d{4}\/drivers\/senna\/driverStandings/, driverStandings('16', [SENNA, '90'])],
  [/drivers\/senna\/results\/2\.json/, total(23)],
  [/drivers\/senna\/results\/3\.json/, total(16)],
  [/drivers\/senna\/grid\/1\/results\.json/, total(65)],
  // Shared drives in the 1950s give several results for one race, so races are counted instead
  [/drivers\/senna\/results\.json/, total(170)],
  [/drivers\/senna\/races\.json/, total(162)],
];

test('a retired champion without a formula1.com page has real career totals', async () => {
  setDate('2026-06-01T12:00:00Z');
  restore = stubFetch(SENNA_ROUTES);
  const profile = await getDriverProfile('senna');
  assert.equal(profile?.careerStats.championships, 3);
  assert.equal(profile?.careerStats.podiums, profile!.careerStats.wins + 23 + 16);
  assert.equal(profile?.careerStats.poles, 65);
  assert.equal(profile?.careerStats.totalRaces, 162);
});

test('a formula1.com page without statistics does not turn into a career of zeros', async () => {
  setDate('2026-06-01T12:30:00Z');
  restore = stubFetch([[/formula1\.com/, '<h1>2024 Driver Standings</h1>'], ...SENNA_ROUTES]);
  const profile = await getDriverProfile('senna');
  assert.equal(profile?.officialStats, null);
  assert.equal(profile?.careerStats.poles, 65);
});

test('career totals that could not be loaded are an error, not zeros', async () => {
  setDate('2026-06-01T13:00:00Z');
  restore = stubFetch([[/drivers\/senna\/grid/, 403], ...SENNA_ROUTES]);
  await assert.rejects(getDriverProfile('senna'));
});

test('a season that failed to load is an error for a retired champion, not one title less', async () => {
  setDate('2026-06-01T14:00:00Z');
  restore = stubFetch([[/1990\/drivers\/senna/, 403], ...SENNA_ROUTES]);
  await assert.rejects(getDriverProfile('senna'));
  restore();
  restore = stubFetch([[/drivers\/senna\/seasons/, 403], ...SENNA_ROUTES]);
  await assert.rejects(getDriverProfile('senna'));
});

const ANTONELLI_ROUTES: Parameters<typeof stubFetch>[0] = [
  [/formula1\.com/, '<dt>Grands Prix Entered</dt><dd>47</dd><dt>World Championships</dt><dd>0</dd><dt>Highest Race Finish</dt><dd>1 (x10)</dd>'],
  [/drivers\/antonelli\.json/, bio(ANTONELLI)],
  [/drivers\/antonelli\/seasons/, seasons('2026')],
  [/2026\/drivers\/antonelli\/driverStandings/, driverStandings('3', [ANTONELLI, '442'])],
  [/2026\/driverStandings/, driverStandings('3', [ANTONELLI, '442'], [RUSSELL, '430'])],
  [/2026\.json/, schedule('2026', 3)],
];

test('a current driver keeps a page when formula1.com and the career totals both fail', async () => {
  setDate('2026-06-01T15:00:00Z');
  restore = stubFetch([[/formula1\.com/, 404], [/antonelli\/(results|grid)/, 403], ...ANTONELLI_ROUTES]);
  assert.equal((await getDriverProfile('antonelli'))?.seasonHistory.length, 1);
});

test('standings whose title check failed are not stored or sent as final', async () => {
  setDate('2026-06-01T16:00:00Z');
  restore = stubFetch([[/2025\.json/, 403], [/2025\/driverStandings/, driverStandings('24', [ANTONELLI, '442'], [RUSSELL, '430'])]]);
  const server = express().use(standingsRouter).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/drivers?season=2025`;
    const failed = await fetch(url);
    assert.doesNotMatch(failed.headers.get('cache-control') ?? '', /86400/);
    await failed.arrayBuffer();
    assert.equal(await cache.get('f1:swr:standings:drivers:2025:latest'), null);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('leading an unfinished season is not a title', async () => {
  setDate('2026-06-02T12:00:00Z');
  restore = stubFetch([[/2026\.json/, schedule('2026', 9)], ...ANTONELLI_ROUTES]);
  assert.equal((await getDriverProfile('antonelli'))?.careerStats.championships, 0);
});

// The season list says two seasons, the 2025 result is available
const ANTONELLI_TWO_SEASONS: Parameters<typeof stubFetch>[0] = [
  [/drivers\/antonelli\/seasons/, seasons('2025', '2026')],
  [/2025\/drivers\/antonelli\/driverStandings/, {
    MRData: { StandingsTable: { StandingsLists: [{ round: '24', DriverStandings: [{ position: '7', points: '150', wins: '0' }] }] } },
  }],
  ...ANTONELLI_ROUTES,
];

test('a current driver whose season list failed to load gets the full history a minute later', async () => {
  setDate('2026-06-02T13:00:00Z');
  restore = stubFetch([[/drivers\/antonelli\/seasons/, 403], ...ANTONELLI_TWO_SEASONS]);
  assert.equal((await getDriverProfile('antonelli'))?.seasonHistory.length, 1);
  restore();
  restore = stubFetch(ANTONELLI_TWO_SEASONS);
  mock.timers.setTime(Date.parse('2026-06-02T13:02:00Z'));
  assert.equal((await getDriverProfile('antonelli'))?.seasonHistory.length, 2);
});

test('a champion whose title check failed gets the title back a minute later', async () => {
  setDate('2026-06-02T14:00:00Z');
  restore = stubFetch([[/2026\.json/, 403], ...ANTONELLI_TWO_SEASONS]);
  assert.equal((await getDriverProfile('antonelli'))?.careerStats.championships, 0);
  restore();
  restore = stubFetch(ANTONELLI_TWO_SEASONS);
  mock.timers.setTime(Date.parse('2026-06-02T14:02:00Z'));
  assert.equal((await getDriverProfile('antonelli'))?.careerStats.championships, 1);
});

test('browsers and the CDN keep an incomplete driver profile for a minute at most', async () => {
  setDate('2026-06-02T15:00:00Z');
  const server = express().use(driversRouter).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const cacheControl = async () => {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/antonelli`);
      await res.arrayBuffer();
      return res.headers.get('cache-control') ?? '';
    };
    restore = stubFetch([[/drivers\/antonelli\/seasons/, 403], ...ANTONELLI_TWO_SEASONS]);
    assert.match(await cacheControl(), /max-age=60,/);
    restore();
    await cache.flush('f1:*');
    restore = stubFetch(ANTONELLI_TWO_SEASONS);
    assert.match(await cacheControl(), /max-age=86400,/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a retired champion does not depend on the current standings', async () => {
  setDate('2026-06-02T16:00:00Z');
  restore = stubFetch([[/2026/, 403], ...SENNA_ROUTES]);
  await getDriverProfile('senna');
  restore();
  mock.timers.setTime(Date.parse('2026-06-02T16:05:00Z'));
  restore = stubFetch([[/./, 403]]);
  assert.equal((await getDriverProfile('senna'))?.careerStats.championships, 3);
});

test('the 2026 title stays with the champion after New Year, before formula1.com counts it', async () => {
  setDate('2027-01-02T12:00:00Z');
  restore = stubFetch(ANTONELLI_ROUTES);
  assert.equal((await getDriverProfile('antonelli'))?.careerStats.championships, 1);
});

test('a finished season keeps its champions when the round lookup fails', async () => {
  setDate('2027-01-02T13:00:00Z');
  let standingsCalls = 0;
  const answered = globalThis.fetch;
  const team = (constructorId: string, points: string) => ({ points, wins: '1', Constructor: { constructorId, name: constructorId } });
  const undo = stubFetch([
    ...ANTONELLI_ROUTES,
    [/2026\/constructorStandings/, {
      MRData: { StandingsTable: { StandingsLists: [{ round: '3', ConstructorStandings: [team('mercedes', '736'), team('ferrari', '700')] }] } },
    }],
  ]);
  const stubbed = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    // Only the first standings request per championship succeeds
    if (/Standings/.test(String(input)) && ++standingsCalls % 2 === 0) return new Response(null, { status: 403 });
    return stubbed(input);
  }) as typeof fetch;
  restore = () => {
    undo();
    globalThis.fetch = answered;
  };
  assert.equal((await getDriverChampionshipStatus('2026')).championId, 'antonelli');
  standingsCalls = 0;
  assert.equal((await getConstructorChampionshipStatus('2026')).championId, 'mercedes');
});

test('a title status that could not be checked is an error, not "undecided"', async () => {
  setDate('2027-01-02T14:00:00Z');
  restore = stubFetch([[/2026\/driverStandings/, 403], [/2026\/constructorStandings/, 403], ...ANTONELLI_ROUTES]);
  await assert.rejects(getDriverChampionshipStatus('2026'));
  await assert.rejects(getConstructorChampionshipStatus('2026'));
});

test('Audi is described by its own page, not by the Sauber one', async () => {
  setDate('2027-01-02T15:00:00Z');
  const page = (name: string, chief: string) => `<dt>Full Team Name</dt><dd>${name}</dd><dt>Team Chief</dt><dd>${chief}</dd>`;
  restore = stubFetch([
    [/teams\/kick-sauber/, page('Stake F1 Team Kick Sauber', 'Jonathan Wheatley')],
    [/jolpi/, { MRData: { total: '0', ConstructorTable: { Constructors: [] }, DriverTable: { Drivers: [] }, SeasonTable: { Seasons: [] } } }],
    [/teams\/audi/, page('Audi Revolut F1 Team', 'Mattia Binotto')],
  ]);
  const profile = await getConstructorProfile('audi');
  assert.equal(profile?.meta.fullName, 'Audi Revolut F1 Team');
  assert.equal(profile?.meta.teamPrincipal, 'Mattia Binotto');
});

/** Counts the career and season requests sent for Senna since the last call. */
function countSennaRequests(): () => number {
  const stubbed = globalThis.fetch;
  let count = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    if (/senna\/(results|grid|races|driverStandings)/.test(String(input))) count++;
    return stubbed(input);
  }) as typeof fetch;
  return () => {
    const seen = count;
    count = 0;
    return seen;
  };
}

test('the finished career of a retired driver is not requested again for a month', async () => {
  setDate('2027-02-01T12:00:00Z');
  restore = stubFetch(SENNA_ROUTES);
  const requests = countSennaRequests();
  await getDriverProfile('senna');
  assert.equal(requests(), 8, '4 seasons and 4 career totals');
  mock.timers.setTime(Date.parse('2027-02-28T12:00:00Z'));
  const profile = await getDriverProfile('senna');
  assert.equal(requests(), 0);
  assert.equal(profile?.careerStats.poles, 65);
  assert.equal(profile?.careerStats.podiums, profile!.careerStats.wins + 23 + 16);
});

test('an answer without a number is an error, not a stored career total', async () => {
  setDate('2027-03-20T12:00:00Z');
  restore = stubFetch([[/drivers\/senna\/grid/, { MRData: {} }], ...SENNA_ROUTES]);
  await assert.rejects(getDriverProfile('senna'));
});

test('a comeback late in the year is counted after New Year, despite the stored career totals', async () => {
  setDate('2027-12-10T12:00:00Z');
  restore = stubFetch(SENNA_ROUTES);
  await getDriverProfile('senna');
  restore();
  mock.timers.setTime(Date.parse('2028-01-05T12:00:00Z'));
  restore = stubFetch([
    [/drivers\/senna\/seasons/, seasons('1988', '1989', '1990', '1991', '2027')],
    [/drivers\/senna\/races\.json/, total(163)],
    ...SENNA_ROUTES,
  ]);
  assert.equal((await getDriverProfile('senna'))?.careerStats.totalRaces, 163);
});

test('before the first race of a season a complete profile is not built again every minute', async () => {
  setDate('2028-01-10T12:00:00Z');
  const empty = { MRData: { StandingsTable: { StandingsLists: [] } } };
  restore = stubFetch([[/2028\/(driver|constructor)Standings/, empty], [/2028\.json/, schedule('2028', 3)], ...ANTONELLI_TWO_SEASONS]);
  await getDriverProfile('antonelli');
  restore();
  mock.timers.setTime(Date.parse('2028-01-10T12:05:00Z'));
  restore = stubFetch([[/./, 403]]);
  assert.equal((await getDriverProfile('antonelli'))?.seasonHistory.length, 2);
});
