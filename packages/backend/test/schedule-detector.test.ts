import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import { runInBackground } from '../src/services/background';
import { cache } from '../src/services/cache';
import { enrichRaceWithScheduleOverrides, forgetKnownOverrides } from '../src/services/schedule-detector';
import type { Race } from '../src/types/f1';
import { clearRaceCalendars } from '../src/utils/season';
import { FakeUpstash } from './fake-upstash';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const race = {
  season: '2027',
  round: '5',
  raceName: 'Race 5',
  date: '2027-05-09',
  time: '13:00:00Z',
  Circuit: { circuitId: 'c', circuitName: 'Circuit', Location: { locality: 'Town', country: 'Land' } },
} as unknown as Race;
const session = (start: string) => ({
  session_key: 1,
  session_name: 'Race',
  circuit_short_name: 'Circuit',
  date_start: start,
  date_end: '2027-05-09T18:00:00Z',
  gmt_offset: '00:00:00',
});

let redis: FakeUpstash;
let clock: NodeJS.Immediate;
let sessions: unknown;
let raceControl: unknown;

before(() => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2027-05-07T12:00:00Z') });
  const run = () => {
    mock.timers.tick(20);
    clock = setImmediate(run);
  };
  run();
});
after(() => {
  clearImmediate(clock);
  mock.timers.reset();
});
beforeEach(async () => {
  clearRaceCalendars();
  forgetKnownOverrides();
  sessions = [session('2027-05-09T14:30:00Z')];
  raceControl = [];
  redis = await FakeUpstash.connect();
  const upstash = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://upstash.test')) return upstash(input, init);
    const answer = url.includes('/sessions') ? sessions : raceControl;
    return answer === 'fails' ? new Response(null, { status: 401 }) : Response.json(answer);
  }) as typeof fetch;
});
afterEach(() => redis.disconnect());

/** What a page gets after the short copy of the last look has expired. */
async function startAfterAWhile(given: Race = race): Promise<string | undefined> {
  mock.timers.tick(6 * MINUTE);
  return (await enrichRaceWithScheduleOverrides(given)).time;
}

test('a corrected start stays while OpenF1 fails, for visitors and for the refresh', async () => {
  assert.equal(await startAfterAWhile(), '14:30:00Z');
  sessions = 'fails';
  assert.equal(await startAfterAWhile(), '14:30:00Z');
  assert.equal(await runInBackground(() => startAfterAWhile(), { fresh: true }), '14:30:00Z');
  forgetKnownOverrides(); // A restart
  assert.equal(await runInBackground(() => startAfterAWhile(), { fresh: true }), '14:30:00Z');
});

test('an empty answer clears the correction, also for a later failure and after a restart', async () => {
  await startAfterAWhile();
  forgetKnownOverrides();
  sessions = [];
  assert.equal(await startAfterAWhile(), '13:00:00Z');
  forgetKnownOverrides();
  sessions = 'fails';
  assert.equal(await startAfterAWhile(), '13:00:00Z');
});

test('a time from race control stays while race control fails, but the timetable is still followed', async () => {
  sessions = [session('2027-05-09T13:00:00Z')];
  raceControl = [{ message: 'START DELAYED - ESTIMATED START TIME 15:15' }];
  assert.equal(await startAfterAWhile(), '15:15:00Z');
  raceControl = 'fails';
  assert.equal(await startAfterAWhile(), '15:15:00Z');

  raceControl = [];
  sessions = [session('2027-05-09T14:30:00Z')];
  assert.equal(await startAfterAWhile(), '14:30:00Z');
  raceControl = 'fails';
  sessions = [session('2027-05-09T16:00:00Z')];
  assert.equal(await startAfterAWhile(), '16:00:00Z');
});

test('a correction of another start time is not used', async () => {
  await startAfterAWhile();
  sessions = 'fails';
  assert.equal(await startAfterAWhile({ ...race, time: '16:00:00Z' }), '16:00:00Z');
});

test('a known correction costs one Redis command, and none once the race is over', async () => {
  const known = () => redis.commands.filter((command) => command.includes('overrides:known')).length;
  for (let look = 0; look < 10; look++) await startAfterAWhile();
  assert.equal(known(), 1);
  mock.timers.tick(5 * DAY);
  sessions = [];
  await startAfterAWhile();
  assert.equal(known(), 1);
  assert.equal(await cache.get('f1:schedule:overrides:known:v1:2027:5'), null);
});
