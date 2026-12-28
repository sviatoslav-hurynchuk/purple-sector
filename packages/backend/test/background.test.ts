import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import { CACHE_TTL, JOLPICA_LIMITS } from '../src/constants';
import {
  BACKGROUND_REQUESTS_PER_HOUR,
  BackgroundPausedError,
  freshSince,
  guardWrite,
  isBackground,
  pauseBackground,
  resetBackgroundBudget,
  runInBackground,
  spendBackgroundRequest,
} from '../src/services/background';
import { cache } from '../src/services/cache';
import { getOfficialF1TeamDetails } from '../src/services/f1-official';
import {
  getConstructorProfile,
  getDriverProfile,
  getNextRace,
  getRacePitStops,
  getRaceSchedule,
} from '../src/services/jolpica';
import { getDriverChampionshipStatus } from '../src/services/jolpica/championship';
import { cachedFetch, jolpicaFetch } from '../src/services/jolpica/client';
import { getOpenF1Stints, getRaceSessionData } from '../src/services/openf1';
import { FakeUpstash } from './fake-upstash';
import { stubFetch } from './helpers';
import { ANTONELLI_ROUTES, FERRARI_ROUTES } from './profile-routes';

type Routes = Parameters<typeof stubFetch>[0];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const FRESH = { fresh: true };
const SWR = { softTtlSeconds: CACHE_TTL.ONE_HOUR, hardTtlSeconds: CACHE_TTL.ONE_DAY };

/** Every address requested from an upstream, in order. */
let sent: string[] = [];
let restore = () => {};
/** Answers the Redis commands while a test runs with the Redis cache. */
let redisFetch: typeof fetch | undefined;
let clock: NodeJS.Immediate;
let allowRealRequests = () => {};

// Mocked timers driven at full speed, so that the time between Jolpica requests costs nothing.
// The clock only moves forward, because the request queues remember it between tests.
before(() => {
  // Requests left in the queues by a finished test must not reach the real APIs. They would also hold up the next test.
  allowRealRequests = stubFetch([]);
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-06-01T12:00:00Z') });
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
  mock.timers.tick(2 * HOUR);
  resetBackgroundBudget();
  sent = [];
  await cache.flush('f1:*');
});
afterEach(() => {
  restore();
  restore = () => {};
});

/** Answers with the given routes. The gate can hold back or replace an answer. */
function answer(routes: Routes, gate?: (url: string) => Promise<Response | void> | Response | void): void {
  restore();
  const undo = stubFetch(routes);
  const stubbed = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (redisFetch && String(input).startsWith('https://upstash.test')) return redisFetch(input, init);
    sent.push(String(input));
    return (await gate?.(String(input))) ?? stubbed(input);
  }) as typeof fetch;
  restore = undo;
}

function latch(): { opened: Promise<void>; open: () => void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 10_000 && !condition(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition(), 'the expected state was not reached');
}

const season = (...names: string[]) => ({
  MRData: { RaceTable: { Races: names.map((raceName, i) => ({ season: '2026', round: String(i + 1), raceName, date: '2026-12-01' })) } },
});
const scheduleRoute = (name: string): Routes => [[/2026\.json/, season(name)]];
const readSchedule = async () => (await getRaceSchedule('2026'))[0].raceName;
const readRoute = async () =>
  (await cache.swr('f1:swr:races:schedule:2026', () => getRaceSchedule('2026'), SWR)).data[0].raceName;

const spendAll = () =>
  runInBackground(async () => {
    for (let i = 0; i < BACKGROUND_REQUESTS_PER_HOUR; i++) spendBackgroundRequest();
  });

// ── Context ──────────────────────────────────────────────────────────────────

test('nested background work keeps the freshness it started with', async () => {
  assert.equal(isBackground(), false);
  assert.equal(freshSince(), undefined);
  await runInBackground(async () => {
    const outer = freshSince();
    assert.ok(outer !== undefined);
    mock.timers.tick(1000);
    await runInBackground(async () => {
      assert.equal(isBackground(), true);
      assert.equal(freshSince(), outer);
    });
    await runInBackground(async () => assert.ok(freshSince()! >= outer + 1000), FRESH);
    assert.equal(freshSince(), outer);
  }, FRESH);
  await runInBackground(async () => assert.equal(freshSince(), undefined));
  assert.equal(isBackground(), false);
});

// ── Fresh reads, in both caches ──────────────────────────────────────────────

for (const kind of ['memory', 'redis'] as const) {
  describe(`fresh reads with the ${kind} cache`, () => {
    let redis: FakeUpstash | undefined;
    beforeEach(async () => {
      if (kind === 'memory') return;
      redis = await FakeUpstash.connect();
      redisFetch = globalThis.fetch;
    });
    afterEach(async () => {
      restore();
      restore = () => {};
      redisFetch = undefined;
      await redis?.disconnect();
    });

    test('a fresh read replaces the cached value and its route copy', async () => {
      answer(scheduleRoute('Old'));
      assert.equal(await readSchedule(), 'Old');
      assert.equal(await readRoute(), 'Old');
      mock.timers.tick(1000);
      answer(scheduleRoute('New'));
      await runInBackground(async () => {
        assert.equal(await readSchedule(), 'New');
        assert.equal(await readRoute(), 'New');
      }, FRESH);
      assert.equal(await readSchedule(), 'New');
      assert.equal(await readRoute(), 'New');
      mock.timers.tick(CACHE_TTL.TEN_MINUTES * 1000); // Past the local layer of the Redis cache
      assert.equal(await readRoute(), 'New');
    });

    test('a value written during the fresh run is reused', async () => {
      answer(scheduleRoute('Old'));
      await readRoute();
      mock.timers.tick(1000);
      sent = [];
      await runInBackground(async () => {
        for (let i = 0; i < 3; i++) {
          await readSchedule();
          await readRoute();
        }
      }, FRESH);
      assert.equal(sent.length, 1);
    });

    test('a failed fresh read keeps the old value', async () => {
      answer(scheduleRoute('Old'));
      await readRoute();
      mock.timers.tick(1000);
      answer([[/2026\.json/, 500]]);
      await assert.rejects(runInBackground(readSchedule, FRESH), /500/);
      await assert.rejects(runInBackground(readRoute, FRESH), /500/);
      sent = [];
      assert.equal(await readSchedule(), 'Old');
      assert.equal(await readRoute(), 'Old');
      assert.equal(sent.length, 0);
    });

    test('finished seasons are not requested again', async () => {
      answer([]);
      await cachedFetch('f1:finished', CACHE_TTL.THIRTY_DAYS, async () => 'kept');
      mock.timers.tick(1000);
      const load = mock.fn(async () => 'again');
      assert.equal(await runInBackground(() => cachedFetch('f1:finished', CACHE_TTL.THIRTY_DAYS, load), FRESH), 'kept');
      assert.equal(load.mock.callCount(), 0);
    });

    test('a fresh value with a short life is not followed by the old one', async () => {
      answer([]);
      await cache.set('f1:short', 'old', CACHE_TTL.SIX_HOURS);
      mock.timers.tick(1000);
      await runInBackground(() => cachedFetch('f1:short', 60, async () => 'new'), FRESH);
      assert.equal(await cache.get('f1:short'), 'new');
      mock.timers.tick(61_000);
      assert.equal(await cache.get('f1:short'), null);
    });
  });
}

test('a value another instance stored during the fresh run is found behind the old local copy', async () => {
  const redis = await FakeUpstash.connect();
  try {
    await cache.set('f1:key', 'old', 3600);
    mock.timers.tick(1000);
    await runInBackground(async () => {
      assert.equal(await cache.get('f1:key'), null);
      redis.seed('f1:key', 'by a visitor of another instance', 3600);
      assert.equal(await cache.get('f1:key'), null, 'it can be built from old parts');
    }, FRESH);
    assert.equal(redis.count('GET f1:key'), 2);
  } finally {
    await redis.disconnect();
  }
});

test('a slow Redis read does not put the old value back into the local layer', async () => {
  const redis = await FakeUpstash.connect();
  const fake = globalThis.fetch;
  const { opened, open } = latch();
  try {
    redis.seed('f1:key', 'old', 3600);
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await fake(input, init);
      if (/"get"/i.test(String(init?.body))) await opened;
      return response;
    }) as typeof fetch;
    const visitor = cache.get('f1:key');
    await until(() => redis.count('GET f1:key') === 1);
    mock.timers.tick(1000);
    await cache.set('f1:key', 'new', 3600);
    open();
    await visitor;
    assert.equal(await cache.get('f1:key'), 'new');
  } finally {
    globalThis.fetch = fake;
    await redis.disconnect();
  }
});

test('a fresh read ignores a "not available" marker', async () => {
  const pitStops = (...laps: string[]) => ({
    MRData: { RaceTable: { Races: [{ PitStops: laps.map((lap) => ({ driverId: 'norris', lap, stop: '1', time: '15:00:00' })) }] } },
  });
  answer([[/pitstops/, pitStops()]]);
  assert.equal(await getRacePitStops('2025', '1'), null);
  mock.timers.tick(1000);
  answer([[/pitstops/, pitStops('12')]]);
  assert.equal(await getRacePitStops('2025', '1'), null, 'a visitor still gets the marker');
  assert.equal((await runInBackground(() => getRacePitStops('2025', '1'), FRESH))?.length, 1);
  assert.equal((await getRacePitStops('2025', '1'))?.length, 1);
});

test('an invalid value is kept until the fresh one has arrived', async () => {
  await cache.set('f1:checked', 'odd', CACHE_TTL.THIRTY_DAYS);
  const read = (load: () => Promise<string>) =>
    runInBackground(() => cachedFetch('f1:checked', 3600, load, { validate: (value) => value === 'good' }), FRESH);
  await assert.rejects(read(() => Promise.reject(new Error('down'))), /down/);
  assert.equal(await cache.get('f1:checked'), 'odd');
  assert.equal(await read(async () => 'good'), 'good');
  assert.equal(await cache.get('f1:checked'), 'good');
});

test('a fresh answer that there is no next race retires the route copy', async () => {
  const read = (race: string | null) =>
    cache.swr('f1:swr:races:next', async () => race, { ...SWR, retireOnNull: true });
  await read('Abu Dhabi');
  mock.timers.tick(1000);
  assert.equal((await runInBackground(() => read(null), FRESH)).data, null);
  assert.equal((await read(null)).data, null);
});

// ── Values visitors store around a fresh run ─────────────────────────────────

for (const [name, read] of [
  ['cachedFetch', (load: () => Promise<string>) => cachedFetch('f1:key', 3600, load)],
  ['swr', async (load: () => Promise<string>) => (await cache.swr('f1:key', load, SWR)).data],
] as const) {
  test(`a visitor request that began before the refresh does not overwrite it (${name})`, async () => {
    const { opened, open } = latch();
    const visitor = read(() => opened.then(() => 'old'));
    mock.timers.tick(1000);
    assert.equal(await runInBackground(() => read(async () => 'new'), FRESH), 'new');
    open();
    assert.equal(await visitor, 'old');
    assert.equal(await read(async () => 'unused'), 'new');
  });

  test(`a fresh read does not trust what a visitor stored during the run (${name})`, async () => {
    const { opened, open } = latch();
    const visitor = read(() => opened.then(() => 'old')); // Asked before the run, stored during it
    mock.timers.tick(1000);
    await runInBackground(async () => {
      open();
      await visitor;
      assert.equal(await read(async () => 'new'), 'new');
    }, FRESH);
    assert.equal(await read(async () => 'unused'), 'new');
  });

  test(`a visitor does not fail with a paused background request (${name})`, async () => {
    const { opened, open } = latch();
    answer([], () => opened);
    const load = async () => {
      await jolpicaFetch('/shared');
      return 'data';
    };
    const background = runInBackground(async () => {
      pauseBackground();
      return read(async () => {
        await opened;
        return load();
      });
    });
    const refused = assert.rejects(background, BackgroundPausedError);
    const startedAt = Date.now();
    const visitor = read(load);
    await until(() => sent.length === 1);
    assert.ok(Date.now() - startedAt < 900, 'the visitor does not wait for the lock of background work either');
    open();
    await refused;
    assert.equal(await visitor, 'data');
  });

  test(`a fresh read does not join an older request (${name})`, async () => {
    const { opened, open } = latch();
    const visitor = read(() => opened.then(() => 'old'));
    mock.timers.tick(1000);
    const fresh = runInBackground(() => read(async () => 'new'), FRESH);
    assert.equal(await fresh, 'new');
    open();
    await visitor;
  });
}

test('a fresh answer that is too incomplete to store does not keep a visitor from storing', async () => {
  const { opened, open } = latch();
  const visitor = cache.swr('f1:key', () => opened.then(() => 'complete'), SWR);
  mock.timers.tick(1000);
  await runInBackground(() => cache.swr('f1:key', async () => 'partial', { ...SWR, shouldCache: () => false }), FRESH);
  open();
  await visitor;
  assert.equal((await cache.swr('f1:key', async () => 'unused', SWR)).data, 'complete');
});

test('a fresh read does not take the old value while another request holds the lock', async () => {
  const read = (load: () => Promise<string>) => cache.swr('f1:key', load, SWR);
  await read(async () => 'old');
  mock.timers.tick(1000);
  const { opened, open } = latch();
  let holding = false;
  const holder = runInBackground(
    () =>
      read(() => {
        holding = true;
        return opened.then(() => 'first run');
      }),
    FRESH
  );
  await until(() => holding);
  mock.timers.tick(1000);
  const { data } = await runInBackground(() => read(async () => 'new'), FRESH);
  assert.equal(data, 'new');
  open();
  await holder;
});

// ── Profiles, formula1.com and OpenF1 ────────────────────────────────────────

type ReadProfile = () => Promise<{ isIncomplete?: boolean } | null>;
const PROFILES: [name: string, read: ReadProfile, routes: Routes, failures: RegExp[]][] = [
  ['driver', () => getDriverProfile('antonelli'), ANTONELLI_ROUTES, [/drivers\/antonelli\/seasons/, /2026\/driverStandings/]],
  ['team', () => getConstructorProfile('ferrari'), FERRARI_ROUTES, [/constructors\/ferrari\/results\/1\.json/]],
];

for (const [name, read, routes, failures] of PROFILES) {
  test(`an incomplete profile does not replace a complete one (${name})`, async () => {
    answer(routes);
    await read();
    const complete = await read(); // As the cache returns it
    assert.equal(complete?.isIncomplete, false);
    for (const failure of failures) {
      mock.timers.tick(1000);
      answer([[failure, 403], ...routes]);
      await assert.rejects(runInBackground(read, FRESH), /403/);
      assert.deepEqual(await read(), complete);
    }
  });

  test(`warming does not leave an incomplete profile for visitors (${name})`, async () => {
    answer([[failures[0], 403], ...routes]);
    await assert.rejects(runInBackground(read), /403/);
    answer(routes);
    assert.equal((await read())?.isIncomplete, false);
  });
}

test('a fresh team profile does not join an older request', async () => {
  const { opened, open } = latch();
  let held = false;
  answer([...FERRARI_ROUTES], (url) => {
    if (held || !url.includes('ferrari.json')) return;
    held = true;
    return opened;
  });
  const visitor = getConstructorProfile('ferrari');
  await until(() => held);
  mock.timers.tick(1000);
  assert.equal((await runInBackground(() => getConstructorProfile('ferrari'), FRESH))?.isIncomplete, false);
  open();
  await visitor;
});

test('a failed formula1.com request keeps the earlier official numbers', async () => {
  const page = (fields: Record<string, string>): string =>
    Object.entries(fields).map(([label, value]) => `<dt>${label}</dt><dd>${value}</dd>`).join('');
  const driverPage = page({ 'Grands Prix Entered': '40', Podiums: '11', 'Pole Positions': '4', 'Season Points': '90' });
  answer([
    [/formula1\.com.*drivers/, driverPage],
    [/formula1\.com.*teams/, page({ 'Team Chief': 'Earlier Chief' })],
    ...ANTONELLI_ROUTES,
  ]);
  await getDriverProfile('antonelli');
  await getOfficialF1TeamDetails('ferrari');

  for (const failure of [404, 500, '<html></html>']) {
    mock.timers.tick(1000);
    sent = [];
    answer([[/formula1\.com.*drivers/, failure], ...ANTONELLI_ROUTES]);
    const profile = await runInBackground(() => getDriverProfile('antonelli'), FRESH);
    assert.ok(sent.some((url) => url.includes('formula1.com')), 'new numbers were asked for');
    assert.equal(profile?.officialStats?.career?.podiums, 11);
    assert.equal(profile?.careerStats.totalRaces, 40);
  }
  answer([[/formula1\.com/, 404]]);
  const team = await runInBackground(() => getOfficialF1TeamDetails('ferrari'), FRESH);
  assert.equal(team?.teamPrincipal, 'Earlier Chief');
});

test('a fresh OpenF1 read does not join an older request', async () => {
  const { opened, open } = latch();
  answer([[/stints/, [{ stint_number: 1 }]]], async () => {
    if (sent.length > 1) return Response.json([{ stint_number: 2 }]);
    await opened;
  });
  const visitor = getOpenF1Stints(9001);
  await until(() => sent.length === 1);
  mock.timers.tick(1000);
  assert.equal((await runInBackground(() => getOpenF1Stints(9001), FRESH))[0].stint_number, 2);
  open();
  assert.equal((await visitor)[0].stint_number, 1);
  assert.equal((await getOpenF1Stints(9001))[0].stint_number, 2);
});

const RACE = {
  season: '2026', round: '1', raceName: 'Bahrain Grand Prix', date: '2026-03-01', time: '15:00:00Z',
  Circuit: { circuitId: 'bahrain', circuitName: 'Bahrain', Location: { locality: 'Sakhir', country: 'Bahrain' } },
};
const RESULT = {
  position: '1', positionText: '1', points: '25', grid: '1', laps: '57', status: 'Finished', number: '1',
  Driver: { driverId: 'max_verstappen', code: 'VER', givenName: 'Max', familyName: 'Verstappen' },
  Constructor: { constructorId: 'red_bull', name: 'Red Bull' },
};
const races = (extra: object = {}) => ({ MRData: { total: '1', RaceTable: { Races: [{ ...RACE, ...extra }] } } });
const telemetry = (lapDuration: number): Routes => [
  [/openf1.*\/sessions/, [{
    session_key: 9472, meeting_key: 1229, session_name: 'Race', session_type: 'Race', year: 2026,
    country_name: 'Bahrain', location: 'Sakhir', circuit_short_name: 'Sakhir', date_start: '2026-03-01T15:00:00+00:00',
  }]],
  [/openf1.*\/drivers/, [{ driver_number: 1, name_acronym: 'NOR', last_name: 'Norris' }]],
  [/openf1.*\/laps/, [{ driver_number: 1, lap_number: 1, lap_duration: lapDuration, date_start: '2026-03-01T15:03:00+00:00' }]],
  [/2026\/1\/results/, races({ Results: [RESULT] })],
  [/2026\/1\/(qualifying|sprint)/, { MRData: { total: '0', RaceTable: { Races: [] } } }],
  [/2026(\/1)?\.json/, races()],
];

test('fresh race telemetry does not join an older request', async () => {
  const { opened, open } = latch();
  let held = false;
  answer(telemetry(97.2), (url) => {
    if (held || !url.includes('/laps')) return;
    held = true;
    return opened;
  });
  const visitor = getRaceSessionData('2026', '1');
  await until(() => held);
  mock.timers.tick(1000);
  const fresh = await runInBackground(() => getRaceSessionData('2026', '1'), FRESH);
  assert.equal(fresh?.isComplete, true);
  open();
  await visitor;
});

test('fresh race telemetry is replaced as a whole or not at all', async () => {
  answer(telemetry(97.2));
  await getRaceSessionData('2026', '1');
  const old = await getRaceSessionData('2026', '1'); // As the cache returns it
  assert.equal(old?.isComplete, true);
  for (const failure of [/openf1.*\/drivers/, /openf1.*\/laps/, /2026\/1\/results/, /2026\.json/]) {
    mock.timers.tick(1000);
    answer([[failure, 403], ...telemetry(90)]);
    await assert.rejects(runInBackground(() => getRaceSessionData('2026', '1'), FRESH), /403/, String(failure));
    assert.deepEqual(await getRaceSessionData('2026', '1'), old);
  }
  mock.timers.tick(1000);
  // Slower than the 3.5 seconds a visitor waits for the results
  answer(telemetry(90), async (url) => {
    if (url.includes('/2026/1/results')) await new Promise((resolve) => setTimeout(resolve, 5000));
  });
  const fresh = await runInBackground(() => getRaceSessionData('2026', '1'), FRESH);
  assert.equal(fresh?.isComplete, true);
  assert.equal(fresh?.laps[0].lapDuration, 90);
  assert.equal((await getRaceSessionData('2026', '1'))?.laps[0].lapDuration, 90);
});

// ── Budget ───────────────────────────────────────────────────────────────────

test('background work stops at 200 requests an hour, visitors do not', async () => {
  answer([]);
  assert.equal(BACKGROUND_REQUESTS_PER_HOUR, 200);
  await runInBackground(async () => {
    for (let i = 0; i < 200; i++) await jolpicaFetch(`/budget/${i}`);
    await assert.rejects(jolpicaFetch('/budget/200'), BackgroundPausedError);
  });
  assert.equal(sent.length, 200);
  await jolpicaFetch('/budget/200');
  assert.equal(sent.length, 201);
  mock.timers.tick(HOUR);
  await runInBackground(() => jolpicaFetch('/budget/200'));
  assert.equal(sent.length, 202);
});

test('the hour is a sliding window', async () => {
  const spend = (count: number) => {
    for (let i = 0; i < count; i++) spendBackgroundRequest();
  };
  spend(150);
  mock.timers.tick(40 * MINUTE);
  spend(50);
  assert.throws(() => spend(1), BackgroundPausedError);
  mock.timers.tick(21 * MINUTE);
  spend(150);
  assert.throws(() => spend(1), BackgroundPausedError);
});

test('every attempt counts, not every call', async () => {
  answer([[/jolpi/, 500]]);
  await runInBackground(async () => {
    for (let i = 0; i < 1000; i++) {
      const error: unknown = await jolpicaFetch(`/broken/${i}`).then(() => null, (err: unknown) => err);
      if (error instanceof BackgroundPausedError) return;
    }
    assert.fail('background work was never refused');
  });
  assert.equal(sent.length, 200);
});

const once429 = (headers?: Record<string, string>) => () =>
  sent.length === 1 ? new Response(null, { status: 429, headers }) : undefined;

test('background work stops on any 429', async () => {
  answer([], once429());
  await runInBackground(async () => {
    await assert.rejects(jolpicaFetch('/limited'), BackgroundPausedError);
    await assert.rejects(jolpicaFetch('/next'), BackgroundPausedError);
    assert.equal(sent.length, 1);
    mock.timers.tick(5 * MINUTE);
    await jolpicaFetch('/next');
    assert.equal(sent.length, 2);
  });
});

test("a visitor's 429 pauses background work and is itself repeated", async () => {
  answer([], once429());
  await jolpicaFetch('/limited');
  assert.equal(sent.length, 2);
  await assert.rejects(runInBackground(() => jolpicaFetch('/next')), BackgroundPausedError);
  await jolpicaFetch('/visitor');
  assert.equal(sent.length, 3);
});

test('background work stops for as long as Jolpica asks, but at least 5 minutes', async () => {
  answer([], once429({ 'retry-after': '1200' }));
  const next = () => runInBackground(() => jolpicaFetch('/next'));
  await assert.rejects(next(), BackgroundPausedError);
  mock.timers.tick(19 * MINUTE);
  await assert.rejects(next(), BackgroundPausedError);
  mock.timers.tick(MINUTE);
  await next();

  pauseBackground(2);
  mock.timers.tick(4 * MINUTE);
  await assert.rejects(next(), BackgroundPausedError);
  mock.timers.tick(MINUTE);
  await next();
});

test('a visitor request sent from a queue started by background work is not counted', async () => {
  answer([]);
  await runInBackground(async () => {
    for (let i = 0; i < 197; i++) spendBackgroundRequest();
  });
  // Three background requests fill the budget and the queue. The visitor's leave from their timers.
  const background = runInBackground(() => Promise.all(['/b1', '/b2', '/b3'].map((path) => jolpicaFetch(path))));
  const visitors = Promise.all(['/v1', '/v2', '/v3'].map((path) => jolpicaFetch(path)));
  await Promise.all([background, visitors]);
  assert.equal(sent.length, 6);
});

test('a background request sent from a queue started by a visitor is counted', async () => {
  answer([]);
  await spendAll();
  const visitors = Promise.all(['/v1', '/v2', '/v3'].map((path) => jolpicaFetch(path)));
  const background = runInBackground(() => jolpicaFetch('/b1'));
  await assert.rejects(background, BackgroundPausedError);
  await visitors;
  assert.equal(sent.length, 3);
});

test('background work in the queue neither refuses nor delays a visitor', async () => {
  answer([]);
  const background = runInBackground(() =>
    Promise.allSettled(Array.from({ length: 210 }, (_, i) => jolpicaFetch(`/background/${i}`)))
  );
  await jolpicaFetch('/visitor');
  // Only the first background request has left when the visitor comes. The others wait for their time in the queue.
  assert.ok(sent.findIndex((url) => url.includes('/visitor')) <= 1, `sent as number ${sent.length}`);
  const refused = (await background).filter((result) => result.status === 'rejected');
  assert.equal(refused.length, 210 - 1 - JOLPICA_LIMITS.MAX_BACKGROUND_WAITING);
  assert.ok(refused.every(({ reason }) => reason instanceof BackgroundPausedError));
});

test('waiting background requests take no places from visitors', async () => {
  answer([]);
  const background = runInBackground(() =>
    Promise.all(Array.from({ length: JOLPICA_LIMITS.MAX_BACKGROUND_WAITING }, (_, i) => jolpicaFetch(`/b/${i}`)))
  );
  const visitors = Array.from({ length: JOLPICA_LIMITS.MAX_QUEUE_CAPACITY + 1 }, (_, i) => jolpicaFetch(`/v/${i}`));
  const results = await Promise.allSettled(visitors);
  assert.deepEqual(results.map((result) => result.status).indexOf('rejected'), JOLPICA_LIMITS.MAX_QUEUE_CAPACITY);
  await background;
});

test('refused background requests do not use up time slots', async () => {
  answer([]);
  await spendAll();
  const startedAt = Date.now();
  await runInBackground(() => Promise.allSettled(Array.from({ length: 10 }, (_, i) => jolpicaFetch(`/b/${i}`))));
  await jolpicaFetch('/visitor');
  assert.ok(Date.now() - startedAt < JOLPICA_LIMITS.MIN_INTERVAL_MS, `sent after ${Date.now() - startedAt} ms`);
  assert.equal(sent.length, 1);
});

for (const [name, read] of [['cachedFetch', readSchedule], ['swr', readRoute]] as const) {
  test(`work without a reserve does not fail with a request that the reserve refuses (${name})`, async () => {
    answer(scheduleRoute('loaded'));
    await runInBackground(async () => {
      for (let i = 0; i < BACKGROUND_REQUESTS_PER_HOUR - 80; i++) spendBackgroundRequest();
    });
    const canWait = runInBackground(read, { reserve: 80 });
    const urgent = runInBackground(read);
    await assert.rejects(canWait, BackgroundPausedError);
    assert.equal(await urgent, 'loaded');
  });
}

// ── Titles ───────────────────────────────────────────────────────────────────

test('a title is not decided by finishes that failed to load', async () => {
  const row = (driverId: string, points: string) => ({
    position: '1', points, wins: '3', Driver: { driverId, givenName: driverId, familyName: driverId }, Constructors: [],
  });
  // One race is left, so the second driver can still draw level on points and on wins
  const table = [row('leader', '125'), { ...row('second', '100'), wins: '2' }];
  const rounds = Array.from({ length: 10 }, (_, i) => ({ season: '2026', round: String(i + 1), date: `2026-05-${10 + i}` }));
  const routes: Routes = [
    [/driverStandings/, { MRData: { StandingsTable: { StandingsLists: [{ season: '2026', round: '9', DriverStandings: table }] } } }],
    [/2026\.json/, { MRData: { RaceTable: { Races: rounds } } }],
  ];
  const finishes = [/drivers\/\w+\/results/, 403] as const;
  answer([[...finishes], ...routes]);
  await assert.rejects(runInBackground(() => getDriverChampionshipStatus('2026'), FRESH), /403/);
  assert.ok(sent.some((url) => finishes[0].test(url)), 'the finishes were asked for');
  assert.equal(await cache.get('f1:championship:drivers:2026'), null);
  assert.equal((await getDriverChampionshipStatus('2026')).season, '2026', 'visitors keep the fallback');
});

// ── Official numbers without a copy of their own ─────────────────────────────

test('a fresh profile takes the official numbers from the stored one when their own copy is gone', async () => {
  const driverPage = '<dt>Grands Prix Entered</dt><dd>40</dd><dt>Podiums</dt><dd>11</dd>';
  answer([[/formula1\.com/, driverPage], ...ANTONELLI_ROUTES]);
  await getDriverProfile('antonelli');
  answer([[/formula1\.com/, '<dt>Team Chief</dt><dd>Earlier Chief</dd>'], ...FERRARI_ROUTES]);
  await getConstructorProfile('ferrari');
  await cache.del('f1:official:driver:current:v1:kimi-antonelli');
  await cache.del('f1:official:team:ferrari');
  mock.timers.tick(1000);

  answer(ANTONELLI_ROUTES); // formula1.com answers 404 here
  const driver = await runInBackground(() => getDriverProfile('antonelli'), FRESH);
  assert.equal(driver?.officialStats?.career?.podiums, 11);
  assert.equal(driver?.careerStats.totalRaces, 40);
  answer(FERRARI_ROUTES);
  const team = await runInBackground(() => getConstructorProfile('ferrari'), FRESH);
  assert.equal(team?.officialDetails?.teamPrincipal, 'Earlier Chief');
  assert.equal(team?.meta.teamPrincipal, 'Earlier Chief');
});

// ── Visitor writes on their way to Redis ─────────────────────────────────────

/** Runs with a Redis whose commands containing the text are held before they arrive or before they are answered. */
async function withHeldCommands(
  held: RegExp,
  when: 'request' | 'response',
  run: (redis: FakeUpstash, waiting: () => number, open: () => void) => Promise<void>,
  fail = false
): Promise<void> {
  const redis = await FakeUpstash.connect();
  const fake = globalThis.fetch;
  const { opened, open } = latch();
  let waiting = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!held.test(String(init?.body))) return fake(input, init);
    const early = when === 'response' ? await fake(input, init) : undefined;
    waiting++;
    await opened;
    if (fail) throw new TypeError('fetch failed');
    return early ?? fake(input, init);
  }) as typeof fetch;
  try {
    await run(redis, () => waiting, open);
  } finally {
    open();
    globalThis.fetch = fake;
    await redis.disconnect();
  }
}

const ticks = async (count: number) => {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
};
const readKey = (value: string) => cachedFetch('f1:key', 3600, async () => value);

for (const when of ['request', 'response'] as const) {
  test(`visitor writes under way do not replace the fresh value (slow ${when})`, async () => {
    await withHeldCommands(/"set".*OLD/i, when, async (_redis, waiting, open) => {
      // One after the other, because the client sends commands of the same moment as one request
      const second = latch();
      let secondLoads = false;
      const viaSwr = cache.swr('f1:key', () => {
        secondLoads = true;
        return second.opened.then(() => 'OLD');
      }, SWR);
      await until(() => secondLoads);
      const visitors = [viaSwr, readKey('OLD')];
      await until(() => waiting() === 1);
      second.open();
      await until(() => waiting() === 2);
      mock.timers.tick(1000);
      const fresh = runInBackground(() => readKey('NEW'), FRESH);
      await ticks(50); // Time for the fresh write to overtake
      open();
      assert.equal(await fresh, 'NEW');
      await Promise.all(visitors);
      assert.equal(await cache.get('f1:key'), 'NEW');
      mock.timers.tick(10 * MINUTE); // Past the local layer
      assert.equal(await cache.get('f1:key'), 'NEW');
    });
  });
}

test('a visitor write under way does not bring back a retired value', async () => {
  await withHeldCommands(/"set".*OLD/i, 'request', async (_redis, waiting, open) => {
    const read = (value: string | null) =>
      cache.swr('f1:swr:races:next', async () => value, { ...SWR, retireOnNull: true });
    const visitor = read('OLD');
    await until(() => waiting() === 1);
    mock.timers.tick(1000);
    const fresh = runInBackground(() => read(null), FRESH);
    await ticks(50);
    open();
    await Promise.all([fresh, visitor]);
    assert.equal(await cache.get('f1:swr:races:next'), null);
  });
});

test('a visitor does not wait for a fresh write', async () => {
  await withHeldCommands(/"set".*NEW/i, 'request', async (_redis, waiting) => {
    const fresh = runInBackground(() => readKey('NEW'), FRESH);
    await until(() => waiting() === 1);
    assert.equal(await readKey('visitor'), 'visitor');
    void fresh;
  });
});

test('a visitor write that fails holds nothing up', async () => {
  const { opened, open } = latch();
  const visitor = guardWrite('f1:key')(() => opened.then(() => Promise.reject(new Error('write failed'))));
  const failed = assert.rejects(visitor, /write failed/);
  const order: string[] = [];
  const fresh = runInBackground(
    () => guardWrite('f1:key')(async () => void order.push('fresh write')),
    FRESH
  );
  await ticks(5);
  order.push('visitor write ends');
  open();
  await Promise.all([failed, fresh]);
  assert.deepEqual(order, ['visitor write ends', 'fresh write']);
});

for (const outcome of ['stored', 'failed'] as const) {
  test(`a visitor request that began during a fresh write does not store after it (${outcome})`, async () => {
    const { opened, open } = latch();
    const written: string[] = [];
    const fresh = runInBackground(
      () =>
        guardWrite('f1:key')(async () => {
          await opened;
          if (outcome === 'failed') throw new Error('write failed');
          written.push('fresh');
        }),
      FRESH
    );
    const settled = outcome === 'failed' ? assert.rejects(fresh, /write failed/) : fresh;
    await ticks(5); // The fresh write is on its way now
    const store = guardWrite('f1:key');
    open();
    await settled;
    await store(async () => void written.push('visitor'));
    assert.deepEqual(written, outcome === 'failed' ? [] : ['fresh']);
  });
}

// ── Official numbers of a driver outside of the registry ─────────────────────

/** A driver the code does not know, with the seasons Jolpica lists. */
const newcomer = (podiums: number, ...seasons: string[]): Routes => [
  [/formula1\.com/, `<dt>Grands Prix Entered</dt><dd>40</dd><dt>Podiums</dt><dd>${podiums}</dd>`],
  [/drivers\/newcomer\.json/, { MRData: { DriverTable: { Drivers: [{ driverId: 'newcomer', givenName: 'New', familyName: 'Comer' }] } } }],
  [/drivers\/newcomer\/seasons/, { MRData: { SeasonTable: { Seasons: seasons.map((year) => ({ season: year })) } } }],
  ...ANTONELLI_ROUTES,
];
const readNewcomer = async () => (await getDriverProfile('newcomer'))?.officialStats?.career?.podiums;

test('the official numbers of a driver who races this season live for hours, those of a former one for a month', async () => {
  const original = cache.set;
  const lifetimes: number[] = [];
  cache.set = (key, value, seconds) => {
    if (key.startsWith('f1:official:driver')) lifetimes.push(seconds);
    return original.call(cache, key, value, seconds);
  };
  try {
    answer(newcomer(1, '2025'));
    await readNewcomer();
    await cache.flush('f1:*');
    answer(newcomer(1, '2025', '2026'));
    await readNewcomer();
  } finally {
    cache.set = original;
  }
  assert.equal(lifetimes[0], CACHE_TTL.THIRTY_DAYS);
  assert.ok(lifetimes[1] <= CACHE_TTL.TWELVE_HOURS, String(lifetimes[1]));
});

test('a fresh run renews numbers that were stored for a month before the driver joined the grid', async () => {
  answer(newcomer(1, '2025'));
  assert.equal(await readNewcomer(), 1);
  // Two runs, because the second one meets what the first one stored
  for (const podiums of [2, 3]) {
    mock.timers.tick(HOUR);
    answer(newcomer(podiums, '2025', '2026'));
    assert.equal(await runInBackground(readNewcomer, FRESH), podiums);
  }
});

test('the numbers from before a driver joined the grid are used while formula1.com does not answer', async () => {
  for (const read of [readNewcomer, () => runInBackground(readNewcomer, FRESH)]) {
    await cache.flush('f1:*');
    answer(newcomer(1, '2025'));
    await readNewcomer();
    await cache.del('f1:driver:profile:v4:newcomer');
    mock.timers.tick(HOUR);
    answer([[/formula1\.com/, 404], ...newcomer(2, '2025', '2026')]);
    assert.equal(await read(), 1);
  }
});
