import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { cache } from '../src/services/cache';
import { getRaceLaps, getRaceResult } from '../src/services/jolpica';
import { getRaceSessionData } from '../src/services/openf1';
import { stubFetch } from './helpers';

let restore = () => {};
beforeEach(() => cache.flush('f1:*'));
afterEach(() => restore());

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
