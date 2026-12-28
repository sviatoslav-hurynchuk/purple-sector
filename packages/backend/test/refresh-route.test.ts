import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import express from 'express';
import adminRouter from '../src/routes/admin';
import refreshRouter from '../src/routes/refresh';
import { resetBackgroundBudget } from '../src/services/background';
import { cache } from '../src/services/cache';
import { warmCache } from '../src/services/jolpica';
import { loadState } from '../src/services/refresh/state';
import { clearRaceCalendars } from '../src/utils/season';
import { isValidSecret } from '../src/utils/secret';
import { recordCacheKeys } from './helpers';
import { SECRET, World } from './refresh-world';

const HOUR = 3_600_000;
const ADMIN_KEY = 'admin-key-value';
const realFetch = globalThis.fetch;

let world: World;
let base: string;
let server: ReturnType<ReturnType<typeof express>['listen']>;
let clock: NodeJS.Immediate;
let output: string[] = [];

// Mocked timers driven at full speed. The clock only moves forward, because the request queues remember it.
before(async () => {
  // In the order of index.ts
  server = express().use('/api/admin', refreshRouter).use('/api/admin', adminRouter).listen(0);
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin`;
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2027-05-03T12:00:00Z') });
  for (const method of ['log', 'warn', 'error'] as const) {
    mock.method(console, method, (...args: unknown[]) => void output.push(args.map(String).join(' ')));
  }
  const run = () => {
    mock.timers.tick(20);
    clock = setImmediate(run);
  };
  run();
});
after(() => {
  clearImmediate(clock);
  mock.timers.reset();
  mock.restoreAll();
  server.closeAllConnections();
  server.close();
});
beforeEach(async () => {
  mock.timers.tick(2 * HOUR);
  resetBackgroundBudget();
  clearRaceCalendars();
  await cache.flush('f1:*');
  output = [];
  world = new World();
  world.install();
  // Between races, so that the first run renews the core data
  world.schedule(-10 * 24, 10 * 24);
  world.finish('1');
  world.setStandings('1', 25, 18);
  // A run ends soon after the core data then, and not in the middle of the next test
  world.failing = [{ match: /ergast\/f1\/(drivers|constructors)\//, status: 400 }];
  process.env['ADMIN_CACHE_KEY'] = ADMIN_KEY;
});
afterEach(async () => {
  delete process.env['ADMIN_CACHE_KEY'];
  await world.uninstall();
});

const call = (headers: Record<string, string> = {}, path = '/refresh', method = 'POST') =>
  realFetch(base + path, { method, headers });
const callWithSecret = () => call({ 'x-refresh-secret': SECRET });
const quiet = () => new Promise((resolve) => setTimeout(resolve, 30_000));

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100_000 && !condition(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition(), `the expected state was not reached: ${output.slice(-5).join('\n')}`);
}

/** A refused call must cost nothing: no request and no Redis command. */
async function assertRefused(headers: Record<string, string>, name: string): Promise<void> {
  const keys = recordCacheKeys();
  try {
    const res = await call(headers);
    assert.equal(res.status, 401, name);
    const body = await res.text();
    for (const secret of [SECRET, ADMIN_KEY]) assert.ok(!body.includes(secret), name);
    await quiet();
  } finally {
    keys.restore();
  }
  assert.deepEqual(world.log, [], name);
  assert.deepEqual([...keys.reads, ...keys.writes], [], name);
}

// ── The secret ───────────────────────────────────────────────────────────────

test('only the exact secret is valid', () => {
  assert.equal(isValidSecret('secret', 'secret'), true);
  // The site gets the trimmed value too, and spaces around a header never arrive
  assert.equal(isValidSecret('secret', ' secret\n'), true);
  for (const given of ['', 'Secret', 'secre', 'secret2', undefined, null, ['secret'], 6]) {
    assert.equal(isValidSecret(given, 'secret'), false, String(given));
  }
  for (const expected of [undefined, '', '  ']) {
    for (const given of ['', '  ', 'undefined', undefined]) assert.equal(isValidSecret(given, expected), false);
  }
});

test('a wrong secret is refused and starts nothing', async () => {
  await assertRefused({}, 'missing');
  await assertRefused({ 'x-refresh-secret': '' }, 'empty');
  await assertRefused({ 'x-refresh-secret': 'wrong' }, 'wrong');
  await assertRefused({ 'x-refresh-secret': `${SECRET}1` }, 'longer');
  await assertRefused({ 'x-refresh-secret': ADMIN_KEY }, 'admin key');
  await assertRefused({ 'x-admin-token': ADMIN_KEY, authorization: `Bearer ${ADMIN_KEY}` }, 'admin headers');
  await assertRefused({ 'x-admin-token': SECRET, authorization: `Bearer ${SECRET}` }, 'secret in other headers');
});

test('without REFRESH_SECRET every call is refused', async () => {
  for (const setting of [undefined, '', ' ']) {
    if (setting === undefined) delete process.env['REFRESH_SECRET'];
    else process.env['REFRESH_SECRET'] = setting;
    await assertRefused({}, 'missing');
    await assertRefused({ 'x-refresh-secret': '' }, 'empty');
    await assertRefused({ 'x-refresh-secret': 'undefined' }, 'undefined');
  }
});

test('the refresh secret does not open the other admin addresses', async () => {
  const headers = { 'x-admin-token': SECRET, 'x-refresh-secret': SECRET };
  assert.equal((await call(headers, '/cache', 'DELETE')).status, 401);
  assert.equal((await call(headers, '/cache/warm')).status, 401);
  assert.equal((await call({ 'x-admin-token': ADMIN_KEY }, '/cache?key=f1:none', 'DELETE')).status, 200);
});

// ── The run ──────────────────────────────────────────────────────────────────

test('a call is answered before the refresh has finished, and a second one starts nothing', async () => {
  let finish = () => {};
  const mayFinish = new Promise<void>((resolve) => (finish = resolve));
  world.onMark = () => mayFinish;

  assert.equal((await callWithSecret()).status, 202);
  await until(() => world.log.includes('mark'));
  assert.equal((await loadState()).dailyAt, undefined);
  const sent = [...world.log];

  assert.equal((await callWithSecret()).status, 202);
  await quiet();
  assert.deepEqual(world.log, sent);

  finish();
  await until(() => world.opened.length > 0);
  await quiet();
  assert.ok((await loadState()).dailyAt);
  assert.ok(!output.join('\n').includes(SECRET));
});

test('an error inside a run is logged, and the next call works', async () => {
  // An unhandled rejection would fail this test
  const { get } = cache;
  cache.get = () => Promise.reject(new Error('broken cache'));
  try {
    assert.equal((await callWithSecret()).status, 202);
    await quiet();
  } finally {
    cache.get = get;
  }
  assert.ok(output.some((line) => line.includes('broken cache')));
  assert.deepEqual(world.log, []);

  assert.equal((await callWithSecret()).status, 202);
  await until(() => world.marks.length > 0);
  await quiet();
});

test('a call that arrives before Redis is connected does no harm', async () => {
  process.env['UPSTASH_REDIS_REST_URL'] = 'https://upstash.test';
  process.env['UPSTASH_REDIS_REST_TOKEN'] = 'token';
  try {
    assert.equal((await callWithSecret()).status, 202);
    await quiet();
  } finally {
    delete process.env['UPSTASH_REDIS_REST_URL'];
    delete process.env['UPSTASH_REDIS_REST_TOKEN'];
  }
  assert.deepEqual(world.log, []);
});

// ── The start of the backend ─────────────────────────────────────────────────

test('the start requests only the next race, the schedule and both standings', async () => {
  await warmCache();
  await quiet();
  const { season } = world;
  const expected = ['/current/next', `/${season}`, `/${season}/driverStandings`, `/${season}/constructorStandings`];
  assert.deepEqual(world.log.sort(), expected.map((path) => `jolpica ${path}`).sort());
});
