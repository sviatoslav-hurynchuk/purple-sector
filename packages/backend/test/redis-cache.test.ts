import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { cache, connectRedis } from '../src/services/cache';
import { readNextRace } from '../src/routes/races';
import { runRefresh } from '../src/services/refresh';
import type { RefreshState } from '../src/services/refresh/state';
import { SessionWatcher } from '../src/services/session-watcher';
import { clearRaceCalendars } from '../src/utils/season';
import type { OpenF1Session } from '../src/types/openf1-types';
import { FakeUpstash } from './fake-upstash';
import { stubFetch } from './helpers';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const swrOptions = { softTtlSeconds: 600, hardTtlSeconds: 3600 };
let redis: FakeUpstash;
let upstream: (url: string) => unknown;
/** Time only moves forward between tests, because the upstream request queues remember it. */
let now = Date.parse('2026-12-05T00:00:00Z');

const advance = (ms: number) => mock.timers.setTime(Date.now() + ms);
/** Lets background revalidation, which nobody awaits, finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// Requests left in the queues by a finished test must not reach the real APIs. Never restored, because they can
// also outlive the last test.
stubFetch([]);
beforeEach(async () => {
  mock.timers.enable({ apis: ['Date'], now });
  upstream = () => [];
  redis = await FakeUpstash.connect((url) => upstream(url));
});
afterEach(async () => {
  now = Date.now() + 1000;
  await redis.disconnect();
  clearRaceCalendars();
  mock.timers.reset();
});

test('repeated reads of the same key cost a single Redis command', async () => {
  redis.seed('f1:key', { value: 1 }, 3600);
  for (let i = 0; i < 10; i++) assert.deepEqual(await cache.get('f1:key'), { value: 1 });
  assert.equal(redis.count('GET f1:key'), 1);
});

test('a value changed by another instance is picked up within five minutes', async () => {
  redis.seed('f1:key', 'old', 3600);
  await cache.get('f1:key');
  redis.seed('f1:key', 'new', 3600);
  advance(5 * MINUTE + 1);
  assert.equal(await cache.get('f1:key'), 'new');
});

test('large payloads are not kept in process memory', async () => {
  redis.seed('f1:big', 'x'.repeat(200_000), 3600);
  await cache.get('f1:big');
  await cache.get('f1:big');
  assert.equal(redis.count('GET f1:big'), 2);
});

test('values that live for a minute or less are not written to Redis', async () => {
  await cache.set('f1:short', 1, 60);
  assert.equal(await cache.get('f1:short'), 1);
  assert.equal(redis.count('SET f1:short'), 0);
});

test('flush also clears the copy in process memory', async () => {
  await cache.set('f1:key', 1, 3600);
  await cache.flush();
  assert.equal(await cache.get('f1:key'), null);
});

test('deleting a key also clears the copy in process memory', async () => {
  await cache.set('f1:key', 1, 3600);
  await cache.del('f1:key');
  assert.equal(await cache.get('f1:key'), null);
});

for (const mode of ['quota', 'offline'] as const) {
  test(`when Redis fails after startup (${mode}) requests are still cached and fast`, async () => {
    redis.mode = mode;
    const fetcher = mock.fn(async () => 'fresh');
    const startedAt = performance.now();

    assert.equal((await cache.swr('f1:page', fetcher, swrOptions)).status, 'MISS');
    assert.equal((await cache.swr('f1:page', fetcher, swrOptions)).status, 'HIT');

    assert.equal(fetcher.mock.callCount(), 1);
    assert.ok(performance.now() - startedAt < 900, 'no waiting on a broken Redis');
  });
}

test('when Redis is away at startup requests are cached in memory, and it is used as soon as it is back', async () => {
  redis.mode = 'offline';
  await connectRedis();
  assert.equal(cache.isConnected(), false);
  const fetcher = mock.fn(async () => 'fresh');
  assert.equal((await cache.swr('f1:page', fetcher, swrOptions)).data, 'fresh');
  assert.equal((await cache.swr('f1:page', fetcher, swrOptions)).status, 'HIT');
  assert.equal(fetcher.mock.callCount(), 1);

  redis.mode = 'ok';
  redis.seed('f1:stored', 'from redis', 3600);
  advance(MINUTE + 1);
  assert.equal(await cache.get('f1:stored'), 'from redis');
  assert.equal(cache.isConnected(), true);
});

test('a failing Redis is reported as disconnected, left alone, and retried after a minute', async () => {
  redis.mode = 'quota';
  await cache.get('f1:a');
  assert.equal(cache.isConnected(), false);

  redis.commands.length = 0;
  for (let i = 0; i < 20; i++) await cache.get(`f1:${i}`);
  assert.equal(redis.commands.length, 0);

  redis.mode = 'ok';
  redis.seed('f1:b', 'from redis', 3600);
  advance(MINUTE + 1);
  assert.equal(await cache.get('f1:b'), 'from redis');
  assert.equal(cache.isConnected(), true);
});

test('a command from before a failure that succeeds after it does not end the pause', async () => {
  const stubbed = globalThis.fetch;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const isSlow = String(init?.body).includes('f1:slow');
    const answer = await stubbed(input, init);
    if (isSlow) await held;
    return answer;
  }) as typeof fetch;
  const startedAt = Date.now();
  const slow = cache.get('f1:slow');
  await settle();
  redis.mode = 'quota';
  await cache.get('f1:a');
  release();
  await slow;
  assert.equal(cache.isConnected(), false, 'the pause goes on');
  await cache.set('f1:only-memory', 1, 3600);

  redis.mode = 'ok';
  advance(MINUTE + 1);
  assert.equal(cache.isConnected(), false, 'nobody has asked Redis yet');
  await cache.get('f1:b');
  assert.equal(cache.isConnected(), true);
  assert.equal(cache.isConnected(startedAt), false, 'a pause since then can have kept values in memory');
  assert.equal(cache.isConnected(Date.now()), true);
});

const grandPrix = {
  season: '2026',
  round: '23',
  raceName: 'Abu Dhabi Grand Prix',
  date: '2026-12-06',
  time: '13:00:00Z',
  Circuit: { circuitName: 'Yas Marina', Location: { locality: 'Abu Dhabi', country: 'UAE' } },
  FirstPractice: { date: '2026-12-04', time: '09:30:00Z' },
};
const jolpica = (url: string) => {
  if (!/jolpi/.test(url)) return [];
  const list = /driverstandings/i.test(url)
    ? { DriverStandings: [{ position: '1', points: '400', wins: '9', Driver: { driverId: 'a' }, Constructors: [] }] }
    : { ConstructorStandings: [{ position: '1', points: '700', wins: '9', Constructor: { constructorId: 'a' } }] };
  return {
    MRData: {
      total: '1',
      RaceTable: { season: '2026', Races: [grandPrix] },
      StandingsTable: { season: '2026', StandingsLists: [{ season: '2026', round: '22', ...list }] },
    },
  };
};
// Before the test with an outage, whose repeated requests can outlive it
test('a day of 144 refresh runs without news costs at most three Redis commands a run', async () => {
  const startedAt = Date.now();
  const raceOn = (time: number) => ({ ...grandPrix, date: new Date(time).toISOString().slice(0, 10), FirstPractice: undefined });
  const races = [raceOn(startedAt - 10 * DAY), raceOn(startedAt + 10 * DAY)];
  const requests: string[] = [];
  upstream = (url) => {
    requests.push(url);
    return url.startsWith('https://site.test') ? { version: 'v1' } : { MRData: { RaceTable: { Races: races } } };
  };
  const state: RefreshState = {
    standings: 'known',
    sessions: {},
    details: {},
    profiles: { standings: 'known', done: [], isComplete: true },
    dailyAt: startedAt,
    warming: { version: 'v1', next: 0, isComplete: true },
  };
  redis.seed('f1:refresh:state:v1', state, 30 * 24 * 3600);
  process.env['REFRESH_SECRET'] = 'secret';
  process.env['FRONTEND_URL'] = 'https://site.test';
  try {
    for (let run = 0; run < 144; run++) {
      await runRefresh();
      advance(10 * MINUTE);
    }
  } finally {
    delete process.env['REFRESH_SECRET'];
    delete process.env['FRONTEND_URL'];
  }
  // Every run got as far as the version of the site, and nothing but the schedule was loaded
  assert.equal(requests.filter((url) => url === 'https://site.test/api/refresh').length, 144);
  assert.equal(new Set(requests).size, 2, requests.join('\n'));
  assert.ok(redis.commands.length <= 3 * 144, `${redis.commands.length} commands`);
});

const openNextRace = async () => {
  await readNextRace();
  await settle();
};

test('the known next race is still served while Jolpica is down', async () => {
  upstream = jolpica;
  await openNextRace();
  upstream = () => {
    throw new TypeError('jolpica down');
  };
  advance(2 * MINUTE);
  await openNextRace();

  const { data } = await cache.swr<{ round: string } | null>('f1:swr:races:next', async () => null, swrOptions);
  assert.equal(data?.round, '23');
});

test('re-checking a finished session every minute reads its snapshot from Redis 12 times an hour', async () => {
  const session = { session_key: 9001 } as OpenF1Session;
  const key = 'f1:openf1:completed_snapshot:v5:9001';
  redis.seed(key, { sessionKey: 9001, status: 'COMPLETED', drivers: [] }, 7200);
  const watcher = new SessionWatcher();
  for (let minute = 0; minute < 60; minute++) {
    assert.equal((await watcher.hydrateCompletedSnapshot(session))?.sessionKey, 9001);
    advance(MINUTE);
  }
  assert.ok(redis.count(`GET ${key}`) <= 12, `${redis.count(`GET ${key}`)} reads`);
});
