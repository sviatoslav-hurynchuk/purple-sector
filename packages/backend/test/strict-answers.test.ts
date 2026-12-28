import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import express from 'express';
import constructorsRouter from '../src/routes/constructors';
import driversRouter from '../src/routes/drivers';
import standingsRouter from '../src/routes/standings';
import { cache } from '../src/services/cache';
import { stubFetch } from './helpers';
import { ANTONELLI_ROUTES, FERRARI_ROUTES, SEASON_ROUTES, drivers, standings, teams } from './profile-routes';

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

async function withServer(run: (get: (path: string) => Promise<Response>) => Promise<void>): Promise<void> {
  const app = express();
  app.use('/api/drivers', driversRouter);
  app.use('/api/constructors', constructorsRouter);
  app.use('/api/standings', standingsRouter);
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  try {
    await run((path) => fetch(base + path));
  } finally {
    server.close();
  }
}

const maxAge = (res: Response) => /max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1];

test('strict answers refuse incomplete data', async () => {
  restore = stubFetch([
    [/2024\/drivers\/antonelli\/driverStandings/, 403],
    [/constructors\/ferrari\/results\/1\.json/, 403],
    // Without the schedule the title cannot be checked
    [/2026\.json/, 403],
    ...ANTONELLI_ROUTES,
    ...FERRARI_ROUTES,
  ]);
  await withServer(async (get) => {
    for (const path of ['/drivers/antonelli', '/constructors/ferrari', '/standings/drivers', '/standings/constructors']) {
      const strict = await get(`${path}?strict=1`);
      assert.equal(strict.status, 503, path);
      assert.match(strict.headers.get('cache-control') ?? '', /no-store/, path);
      assert.equal((await get(path)).status, 200, path);
    }
  });
});

test('strict answers pass complete data, standings after a round and empty standings', async () => {
  restore = stubFetch([
    [/2025\/(driver|constructor)Standings/, { MRData: { StandingsTable: { StandingsLists: [] } } }],
    [/2026\/5\/driverStandings/, standings('DriverStandings', 'antonelli')],
    ...ANTONELLI_ROUTES,
    ...FERRARI_ROUTES,
  ]);
  await withServer(async (get) => {
    for (const path of [
      '/drivers/antonelli?strict=1',
      '/constructors/ferrari?strict=1',
      '/standings/drivers?strict=1',
      '/standings/drivers?round=5&strict=1',
      '/standings/drivers?season=2025&strict=1',
      '/standings/constructors?season=2025&strict=1',
    ]) {
      assert.equal((await get(path)).status, 200, path);
    }
  });
});

test('an incomplete team profile is cached by browsers for one minute', async () => {
  restore = stubFetch([[/constructors\/ferrari\/results\/1\.json/, 403], ...FERRARI_ROUTES]);
  await withServer(async (get) => {
    assert.equal(maxAge(await get('/constructors/ferrari')), '60');
  });
});

const LIST_ROUTES: Parameters<typeof stubFetch>[0] = [
  [/2026\/drivers\.json/, drivers('doohan')],
  [/2026\/constructors\.json/, teams('andretti')],
  [/2026\/driverStandings/, standings('DriverStandings', 'crawford')],
  [/2026\/constructorStandings/, standings('ConstructorStandings', 'porsche')],
  ...SEASON_ROUTES,
];

test('current profiles', async () => {
  restore = stubFetch(LIST_ROUTES);
  const expected: [path: string, isCurrent: boolean][] = [
    ['/drivers/doohan', true],
    ['/drivers/crawford', true],
    ['/drivers/bortoleto', true],
    ['/drivers/verstappen', true],
    ['/drivers/michael_schumacher', false],
    ['/constructors/andretti', true],
    ['/constructors/porsche', true],
    ['/constructors/cadillac', true],
    ['/constructors/redbullracing', true],
    ['/constructors/brabham', false],
  ];
  await withServer(async (get) => {
    for (const [path, isCurrent] of expected) {
      const res = await get(`${path}/current`);
      assert.equal(res.status, 200, path);
      assert.deepEqual(await res.json(), { isCurrent }, path);
    }
    assert.equal((await get('/drivers/no%20one/current')).status, 400);
    assert.equal((await get('/constructors/no%20one/current')).status, 400);
  });
});

test('the answer about a current profile is cached as long as the standings it depends on', async () => {
  restore = stubFetch(LIST_ROUTES);
  await withServer(async (get) => {
    // Loads the calendar, by which this Monday in June is not a race weekend
    assert.equal(maxAge(await get('/standings/drivers')), '300');
    for (const path of ['/drivers/doohan/current', '/constructors/andretti/current']) {
      assert.equal(maxAge(await get(path)), '300', path);
    }
  });
});

test('current profiles answer with an error when a list fails to load', async () => {
  restore = stubFetch([[/2026\/drivers\.json/, 403], ...LIST_ROUTES]);
  await withServer(async (get) => {
    assert.equal((await get('/drivers/bortoleto/current')).status, 500);
    assert.equal((await get('/constructors/cadillac/current')).status, 500);
  });
});

test('an incomplete team profile is not requested again within its minute', async () => {
  restore = stubFetch([[/constructors\/ferrari\/results\/1\.json/, 403], ...FERRARI_ROUTES]);
  const stubbed = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (input, init) => {
    // Only the team requests: an earlier test can leave others waiting in the Jolpica queue
    if (/jolpi.*constructors\/ferrari/.test(String(input))) requests++;
    return stubbed(input, init);
  };
  await withServer(async (get) => {
    const path = '/constructors/ferrari?strict=1';
    assert.equal((await get(path)).status, 503);
    const first = requests;
    assert.equal((await get(path)).status, 503);
    assert.equal(requests, first);
    mock.timers.tick(61_000);
    assert.equal((await get(path)).status, 503);
    assert.equal(requests, first * 2);
  });
});
