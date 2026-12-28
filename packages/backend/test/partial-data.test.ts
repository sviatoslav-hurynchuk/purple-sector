import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import { cache } from '../src/services/cache';
import { getConstructorProfile, getDriverProfile, getRaceLaps, getRaceResult } from '../src/services/jolpica';
import { getRaceSessionData } from '../src/services/openf1';
import { recordCacheKeys, stubFetch } from './helpers';
import { ANTONELLI_ROUTES, FERRARI_ROUTES, teams } from './profile-routes';

let restore = () => {};
let clock: NodeJS.Timeout | undefined;
// One clock for the whole file, always moving forward: the Jolpica queue schedules requests by it
before(() => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-01T12:00:00Z') });
  clock = setInterval(() => mock.timers.tick(100), 10);
});
after(() => {
  clearInterval(clock);
  mock.timers.reset();
});
beforeEach(() => cache.flush('f1:*'));
afterEach(() => restore());

/** Runs the call and reports the lifetime it stored the key for. */
async function recordTtl<T>(key: string, run: () => Promise<T>): Promise<{ result: T; ttl: number | undefined }> {
  const original = cache.set;
  let ttl: number | undefined;
  cache.set = (k, value, seconds) => {
    if (k === key) ttl = seconds;
    return original.call(cache, k, value, seconds);
  };
  try {
    return { result: await run(), ttl };
  } finally {
    cache.set = original;
  }
}

const RACE = {
  season: '2024',
  round: '1',
  raceName: 'Bahrain Grand Prix',
  date: '2024-03-02',
  time: '15:00:00Z',
  Circuit: { circuitId: 'bahrain', circuitName: 'Bahrain', Location: { locality: 'Sakhir', country: 'Bahrain' } },
};
const races = (extra: object = {}) => ({ MRData: { total: '1', RaceTable: { Races: [{ ...RACE, ...extra }] } } });
const RESULT = {
  position: '1', positionText: '1', points: '26', grid: '1', laps: '57', status: 'Finished', number: '1',
  Driver: { driverId: 'max_verstappen', code: 'VER', givenName: 'Max', familyName: 'Verstappen' },
  Constructor: { constructorId: 'red_bull', name: 'Red Bull' },
};
const JOLPICA: Parameters<typeof stubFetch>[0] = [
  [/2024\/1\/results/, races({ Results: [RESULT] })],
  [/2024\/1\/qualifying/, races({ QualifyingResults: [{ position: '1', Q1: '1:30.0' }] })],
  [/2024\/1\/sprint/, { MRData: { total: '0', RaceTable: { Races: [] } } }],
  [/2024\/1\/laps/, races({ Laps: [{ number: '1', Timings: [{ driverId: 'max_verstappen', position: '1', time: '1:37.2' }] }] })],
  [/2024\/1\.json/, races()],
  [/2024\.json/, races()],
];

test('a race whose qualifying failed to load is not stored without it', async () => {
  restore = stubFetch([[/qualifying/, 403], ...JOLPICA]);
  await assert.rejects(getRaceResult('2024', '1'));
  restore();
  restore = stubFetch(JOLPICA);
  const race = await getRaceResult('2024', '1');
  assert.ok(race && 'QualifyingResults' in race);
});

test('lap data is not stored without its drivers when the results fail to load', async () => {
  restore = stubFetch([[/results/, 403], ...JOLPICA]);
  await assert.rejects(getRaceLaps('2024', '1'));
  restore();
  restore = stubFetch(JOLPICA);
  assert.equal((await getRaceLaps('2024', '1'))?.drivers.length, 1);
});

test('telemetry of a finished race is not stored without a part that failed to load', async () => {
  const openF1: Parameters<typeof stubFetch>[0] = [
    [/openf1.*\/sessions/, [{
      session_key: 9472, meeting_key: 1229, session_name: 'Race', session_type: 'Race', year: 2024,
      country_name: 'Bahrain', location: 'Sakhir', circuit_short_name: 'Sakhir',
      date_start: '2024-03-02T15:00:00+00:00', date_end: '2024-03-02T17:00:00+00:00',
    }]],
    [/openf1.*\/drivers/, [{ driver_number: 1, name_acronym: 'VER', last_name: 'Verstappen' }]],
    [/openf1.*\/laps/, [{ driver_number: 1, lap_number: 1, lap_duration: 97.2, date_start: '2024-03-02T15:03:00+00:00' }]],
  ];
  restore = stubFetch([[/openf1.*\/laps/, 403], ...openF1, ...JOLPICA]);
  await assert.rejects(getRaceSessionData('2024', '1'));
  restore();
  await cache.flush('f1:*');
  restore = stubFetch([[/openf1.*\/laps/, 403], ...openF1, [/2024\/1\/results/, 403], ...JOLPICA]);
  await assert.rejects(getRaceSessionData('2024', '1'), 'also when the race results are missing');
  restore();
  restore = stubFetch([...openF1, ...JOLPICA]);
  const recovered = await getRaceSessionData('2024', '1');
  assert.equal(recovered?.laps.length, 1);
  assert.equal(recovered?.isComplete, true);
});

const ANTONELLI_KEY = 'f1:driver:profile:v4:antonelli';

test('a season without standings does not make a driver profile incomplete', async () => {
  restore = stubFetch([
    [/2024\/drivers\/antonelli\/driverStandings/, { MRData: { StandingsTable: { StandingsLists: [] } } }],
    ...ANTONELLI_ROUTES,
  ]);
  const { result, ttl } = await recordTtl(ANTONELLI_KEY, () => getDriverProfile('antonelli'));
  assert.ok(ttl !== undefined && ttl > 60, `ttl was ${ttl}`);
  assert.equal(result?.isIncomplete, false);
});

test('a finished season without a standing is remembered for a day', async () => {
  restore = stubFetch([
    [/2024\/drivers\/antonelli\/driverStandings/, { MRData: { StandingsTable: { StandingsLists: [] } } }],
    ...ANTONELLI_ROUTES,
  ]);
  const { ttl } = await recordTtl('f1:driver:antonelli:standing:2024', () => getDriverProfile('antonelli'));
  assert.equal(ttl, 86400);
});

// A 403 is not retried by the client, so the failure is immediate
test('a failed season keeps the profile incomplete for one minute', async () => {
  restore = stubFetch([[/2024\/drivers\/antonelli\/driverStandings/, 403], ...ANTONELLI_ROUTES]);
  const { result, ttl } = await recordTtl(ANTONELLI_KEY, () => getDriverProfile('antonelli'));
  assert.equal(result?.isIncomplete, true);
  assert.equal(ttl, 60);
});

test('a known team with a failed request is marked incomplete and kept for one minute', async () => {
  restore = stubFetch([[/constructors\/ferrari\/results\/1\.json/, 403], ...FERRARI_ROUTES]);
  const { result, ttl } = await recordTtl('f1:constructor:profile:ferrari', () => getConstructorProfile('ferrari'));
  assert.equal(result?.isIncomplete, true);
  assert.equal(ttl, 60);
});

test('an unknown team with a failed request is an error, not a missing team', async () => {
  restore = stubFetch([[/constructors\/coloni\.json/, 403]]);
  const keys = recordCacheKeys();
  try {
    await assert.rejects(getConstructorProfile('coloni'), /403/);
    assert.ok(!keys.writes.includes('f1:constructor:profile:coloni'));
  } finally {
    keys.restore();
  }
});

test('an unknown team is an error also when a later request fails', async () => {
  restore = stubFetch([
    [/constructors\/coloni\/results\/1\.json/, 403],
    [/constructors\/coloni\.json/, teams('coloni')],
  ]);
  const keys = recordCacheKeys();
  try {
    await assert.rejects(getConstructorProfile('coloni'), /403/);
    assert.ok(!keys.writes.includes('f1:constructor:profile:coloni'));
  } finally {
    keys.restore();
  }
});

test('a team Jolpica does not know is still not found', async () => {
  restore = stubFetch([[/constructors\/nobody\.json/, teams()]]);
  assert.equal(await getConstructorProfile('nobody'), null);
});
