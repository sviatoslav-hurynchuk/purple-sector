import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { cache } from '../src/services/cache';
import { cacheRefresher } from '../src/services/cache-refresher';
import { LivePollingEngine } from '../src/services/live-polling';
import openF1Router from '../src/routes/openf1';
import { getRaceSchedule } from '../src/services/jolpica/races';
import { clearRaceCalendars, isRaceWeekend, registerRaceCalendar } from '../src/utils/season';
import type { Race } from '../src/types/f1';
import type { OpenF1Session } from '../src/types/openf1-types';
import { recordCacheKeys, stubFetch } from './helpers';

const HOUR = 60 * 60 * 1000;
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  mock.timers.reset();
});

const session = {
  session_key: 9001,
  meeting_key: 1,
  session_name: 'Race',
  session_type: 'Race',
  circuit_short_name: 'Test',
  country_name: 'Test',
  date_start: '2026-12-06T13:00:00Z',
  date_end: '2026-12-06T15:00:00Z',
  year: 2026,
} as unknown as OpenF1Session;

test('live polling keeps session state in process memory, not in the cache', async () => {
  let gap = 1;
  cleanups.push(stubFetch([
      [/\/sessions/, [session]],
      [/\/drivers/, [{ driver_number: 1, first_name: 'A', last_name: 'B', name_acronym: 'AAA' }]],
    ]));
  const base = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) =>
    /\/intervals/.test(String(input))
      ? new Response(
          JSON.stringify([
            { driver_number: 1, gap_to_leader: gap++, interval: 1, date: new Date().toISOString() },
          ])
        )
      : base(input)) as typeof fetch;
  const keys = recordCacheKeys();
  cleanups.push(keys.restore);

  const engine = new LivePollingEngine();
  cleanups.push(() => engine.stop());
  let updates = 0;
  assert.equal(await engine.start(session.session_key), true);
  await new Promise<void>((resolve) => {
    engine.on('state', () => ++updates && resolve());
  });

  assert.ok(updates > 0, 'a poll cycle published new state');
  assert.deepEqual(keys.writes.filter((k) => k.startsWith('f1:session:')), []);
});

test('the background refresher never loads full race telemetry, even on a race weekend', async () => {
  const day = (offset: number) => new Date(Date.now() + offset * 24 * HOUR).toISOString().slice(0, 10);
  const season = String(new Date().getFullYear());
  const grandPrix = (round: string, date: string) => ({
    season,
    round,
    raceName: `Round ${round}`,
    date,
    time: '12:00:00Z',
    Circuit: { circuitName: 'Test', Location: { locality: 'Test', country: 'Test' } },
    FirstPractice: { date },
  });
  const races = [grandPrix('1', day(-7)), grandPrix('2', day(0)), grandPrix('3', day(1))];
  cleanups.push(
    stubFetch([
      [/current\/next/, { MRData: { RaceTable: { Races: [races[2]] } } }],
      [new RegExp(`/${season}(\\.json)?(\\?|$)`), { MRData: { RaceTable: { Races: races } } }],
    ])
  );
  const keys = recordCacheKeys();
  cleanups.push(keys.restore);

  await (cacheRefresher as unknown as { refreshHotKeys(): Promise<void> }).refreshHotKeys();

  assert.ok(keys.reads.includes('f1:swr:races:next'), 'light keys are still warmed');
  assert.deepEqual(
    keys.reads.filter((k) => /openf1:(race|session_data)/.test(k)),
    []
  );
});

test('completed race telemetry is not rewritten to the cache minutes after it was stored', async () => {
  const start = Date.now();
  mock.timers.enable({ apis: ['Date'], now: start });
  await cache.set('f1:openf1:session_data:v14:2024:1', { isComplete: true, laps: [] }, 24 * 3600);
  const server = express().use(openF1Router).listen(0);
  cleanups.push(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/race/2024/1`;

  assert.equal((await fetch(url)).headers.get('x-cache-status'), 'MISS');
  mock.timers.setTime(start + 5 * 60_000);
  assert.equal((await fetch(url)).headers.get('x-cache-status'), 'HIT');
});

test('loading the season schedule teaches the backend when race weekends are', async () => {
  clearRaceCalendars();
  cleanups.push(clearRaceCalendars);
  await cache.flush('f1:schedule:*');
  const season = new Date().getFullYear();
  const race = { season: String(season), round: '1', date: `${season}-06-14`, time: '13:00:00Z' };
  cleanups.push(stubFetch([[/jolpi/, { MRData: { RaceTable: { Races: [race] } } }]]));

  await getRaceSchedule(season);

  const weekAfter = new Date(Date.UTC(season, 5, 14 + 6));
  const friday = new Date(weekAfter.getTime() + ((5 - weekAfter.getUTCDay() + 7) % 7) * 24 * HOUR);
  assert.equal(friday.getUTCDay(), 5);
  assert.equal(isRaceWeekend(friday), false);
  assert.equal(isRaceWeekend(new Date(`${season}-06-14T13:00:00Z`)), true);
});

test('on a race weekend the refresher runs at most every two minutes to stay within the Redis quota', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-12-05T12:00:00Z') });
  registerRaceCalendar('2026', [{ date: '2026-12-06', time: '13:00:00Z' } as Race]);
  cleanups.push(clearRaceCalendars);
  const refresher = cacheRefresher as unknown as { refreshHotKeys(): Promise<void> };
  const refresh = mock.method(refresher, 'refreshHotKeys', async () => {});
  cleanups.push(() => refresh.mock.restore());
  cleanups.push(() => cacheRefresher.stop());

  cacheRefresher.start();
  for (let second = 0; second < 3600; second++) {
    mock.timers.tick(1000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  const runs = refresh.mock.callCount();
  assert.ok(runs >= 29 && runs <= 30, `expected 30 runs an hour, got ${runs}`);
});
