import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { cache, connectRedis } from '../src/services/cache';
import { cacheRefresher } from '../src/services/cache-refresher';
import { SessionWatcher } from '../src/services/session-watcher';
import { clearRaceCalendars } from '../src/utils/season';
import type { OpenF1Session } from '../src/types/openf1-types';
import { FakeUpstash } from './fake-upstash';
import { stubFetch } from './helpers';

const MINUTE = 60_000;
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
const refreshOnce = async () => {
  await (cacheRefresher as unknown as { refreshHotKeys(): Promise<void> }).refreshHotKeys();
  await settle();
};

test('the refresher keeps serving the known next race while Jolpica is down', async () => {
  upstream = jolpica;
  await refreshOnce();
  upstream = () => {
    throw new TypeError('jolpica down');
  };
  advance(2 * MINUTE);
  await refreshOnce();

  const { data } = await cache.swr<{ round: string } | null>('f1:swr:races:next', async () => null, swrOptions);
  assert.equal(data?.round, '23');
});

test('a race weekend of background refreshing stays under 10,000 Redis commands a day', async () => {
  upstream = jolpica;
  await refreshOnce();
  redis.commands.length = 0;
  const hours = 0.5;
  for (let run = 0; run < hours * 30; run++) {
    advance(2 * MINUTE);
    await refreshOnce();
  }
  const perDay = (redis.commands.length / hours) * 24;
  assert.ok(perDay < 10_000, `${perDay} commands a day`);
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
