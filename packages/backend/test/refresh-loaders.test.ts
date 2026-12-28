import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import { getEnrichedDriverStandings } from '../src/routes/standings';
import {
  BackgroundPausedError,
  backgroundRequestCount,
  pauseBackground,
  resetBackgroundBudget,
  runInBackground,
} from '../src/services/background';
import { cache } from '../src/services/cache';
import { getSeasonHeadToHead } from '../src/services/head-to-head';
import { getRaceResult } from '../src/services/jolpica';
import { mapConcurrent } from '../src/services/jolpica/client';
import { getSeasonReliability } from '../src/services/reliability';
import { clearRaceCalendars } from '../src/utils/season';
import { stubFetch } from './helpers';
import { standings } from './profile-routes';

type Routes = Parameters<typeof stubFetch>[0];

const MINUTE = 60_000;
const FRESH = { fresh: true };

let sent: string[] = [];
let restore = () => {};
let allowRealRequests = () => {};
let clock: NodeJS.Immediate;

// The same clock as in background.test.ts: mocked timers driven at full speed.
before(() => {
  allowRealRequests = stubFetch([]);
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2027-03-07T18:00:00Z') });
  const run = () => {
    mock.timers.tick(20);
    clock = setImmediate(run);
  };
  run();
});
after(() => {
  clearImmediate(clock);
  mock.timers.reset();
  allowRealRequests();
});
beforeEach(async () => {
  resetBackgroundBudget();
  clearRaceCalendars();
  sent = [];
  await cache.flush('f1:*');
});
afterEach(() => {
  restore();
  restore = () => {};
});

function answer(routes: Routes, slow?: { match: RegExp; ms: number; ended: () => void }): void {
  const undo = stubFetch(routes);
  const stubbed = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    sent.push(String(input));
    if (slow?.match.test(String(input))) {
      await new Promise((resolve) => setTimeout(resolve, slow.ms));
      slow.ended();
    }
    return stubbed(input);
  }) as typeof fetch;
  restore = undo;
}

const races = (...list: object[]) => ({ MRData: { total: '0', RaceTable: { Races: list } } });
const WEEKEND = races({
  season: '2027',
  round: '1',
  date: '2027-03-07',
  time: '15:00:00Z',
  FirstPractice: { date: '2027-03-05' },
});

test('a failed background load ends only after its other requests', async () => {
  let ended = false;
  answer([[/2027\/1\.json/, WEEKEND], [/2027\/1\/results/, 400], [/2027\/1/, races()]], {
    match: /2027\/1\/qualifying/,
    ms: 2000,
    ended: () => (ended = true),
  });
  await assert.rejects(runInBackground(() => getRaceResult('2027', '1'), FRESH), /400/);
  assert.equal(ended, true);
});

test('a visitor gets the error at once', async () => {
  let ended = false;
  answer([[/2027\/1\.json/, WEEKEND], [/2027\/1\/results/, 400], [/2027\/1/, races()]], {
    match: /2027\/1\/qualifying/,
    ms: 5000,
    ended: () => (ended = true),
  });
  await assert.rejects(getRaceResult('2027', '1'), /400/);
  assert.equal(ended, false);
});

test('after a failure background work starts no more items', async () => {
  const started: number[] = [];
  const run = () =>
    mapConcurrent([0, 1, 2, 3, 4, 5], 2, async (item) => {
      started.push(item);
      await new Promise((resolve) => setTimeout(resolve, item === 0 ? 100 : 500));
      if (item === 0) throw new Error('failed');
    });
  await assert.rejects(runInBackground(run), /failed/);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.deepEqual(started, [0, 1]);
});

test('a title check that fails is a failure in background work and null for a visitor', async () => {
  answer([[/2027\/driverStandings/, standings('DriverStandings', 'norris', 'piastri')], [/2027\.json/, 400]]);
  await assert.rejects(runInBackground(() => getEnrichedDriverStandings('2027'), FRESH), /400/);
  assert.equal((await getEnrichedDriverStandings('2027')).championship, null);
});

test('a title check during a pause ends background work', async () => {
  answer([[/2027\/driverStandings/, standings('DriverStandings', 'norris', 'piastri')]]);
  await getEnrichedDriverStandings('2027'); // the standings are cached now, the title is not
  pauseBackground();
  await assert.rejects(runInBackground(() => getEnrichedDriverStandings('2027')), BackgroundPausedError);
});

// Pages are opened up to minutes after the load. What has expired by then is requested as a visitor, outside the budget.
for (const [name, load] of [['head-to-head', getSeasonHeadToHead], ['reliability', getSeasonReliability]] as const) {
  test(`${name} of a race weekend is kept for 15 minutes when a refresh stored it, else for one`, async () => {
    answer([[/2027\.json/, WEEKEND], [/2027\/(results|qualifying)/, races()]]);
    const requestsAfter = async (ms: number) => {
      mock.timers.tick(ms);
      sent = [];
      await load('2027');
      return sent.length;
    };
    await runInBackground<unknown>(() => load('2027'), FRESH);
    assert.equal(await requestsAfter(14 * MINUTE), 0);
    assert.ok((await requestsAfter(2 * MINUTE)) > 0, 'expired after 15 minutes');
    assert.ok((await requestsAfter(2 * MINUTE)) > 0, 'a visitor stores it for one minute');
  });
}

test('the budget knows how many requests background work has sent', async () => {
  answer([[/2027\/1\.json/, WEEKEND], [/2027\/1/, races()]]);
  const before = backgroundRequestCount();
  await getRaceResult('2027', '1');
  assert.equal(backgroundRequestCount() - before, 0);
  await runInBackground(() => getRaceResult('2027', '1'), FRESH);
  assert.equal(backgroundRequestCount() - before, 4);
});
