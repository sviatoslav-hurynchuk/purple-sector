import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import express from 'express';
import openF1Router from '../src/routes/openf1';
import { cache } from '../src/services/cache';
import { buildDriverMap, canRaceDataGrow, getRaceHighlights, getRaceSessionData } from '../src/services/openf1';
import { recordCacheKeys, stubFetch } from './helpers';

type Routes = Parameters<typeof stubFetch>[0];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HIGHLIGHTS_KEY = 'f1:openf1:highlights:v1:2026:1';
const SESSION_DATA_KEY = 'f1:openf1:session_data:v15:2026:1';

let cleanups: (() => void)[] = [];
let clock: NodeJS.Immediate;
let allowRealRequests = () => {};

// Mocked timers driven at full speed, so that the pauses between requests cost nothing.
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
beforeEach(() => cache.flush('f1:*'));
afterEach(() => {
  cleanups.reverse().forEach((cleanup) => cleanup());
  cleanups = [];
});

const answer = (routes: Routes) => void cleanups.push(stubFetch(routes));

function record(): { reads: string[]; writes: string[] } {
  const keys = recordCacheKeys();
  cleanups.push(keys.restore);
  return keys;
}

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

async function withServer(run: (get: (path: string) => Promise<Response>) => Promise<void>): Promise<void> {
  const server = express().use('/api/openf1', openF1Router).listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/openf1`;
  try {
    await run((path) => fetch(base + path));
  } finally {
    server.close();
  }
}

const RESULT = {
  position: '1', positionText: '1', points: '25', grid: '1', laps: '57', status: 'Finished', number: '1',
  Driver: { driverId: 'norris', code: 'NOR', givenName: 'Lando', familyName: 'Norris' },
  Constructor: { constructorId: 'mclaren', name: 'McLaren' },
};
const DRIVERS: Routes[number] = [/openf1.*\/drivers/, [{ driver_number: 1, name_acronym: 'NOR', last_name: 'Norris' }]];
const NO_SESSION: Routes[number] = [/openf1.*\/sessions/, []];

/** Round 1 of 2026 with one radio message, unless a part is switched off. */
function race(startedAgoMs: number, { results = true, radio = true, laps = true } = {}): Routes {
  const startMs = Date.now() - startedAgoMs;
  const at = (minutes: number) => new Date(startMs + minutes * MINUTE).toISOString();
  const [date, time] = [at(0).slice(0, 10), at(0).slice(11)];
  const races = (extra: object = {}) => ({
    MRData: {
      total: '1',
      RaceTable: {
        Races: [{
          season: '2026', round: '1', raceName: 'Bahrain Grand Prix', date, time,
          Circuit: { circuitId: 'bahrain', circuitName: 'Bahrain', Location: { locality: 'Sakhir', country: 'Bahrain' } },
          ...extra,
        }],
      },
    },
  });
  return [
    [/openf1.*\/sessions/, [{
      session_key: 9472, meeting_key: 1229, session_name: 'Race', session_type: 'Race', year: 2026,
      country_name: 'Bahrain', location: 'Sakhir', circuit_short_name: 'Sakhir', date_start: at(0),
    }]],
    DRIVERS,
    [/openf1.*\/laps/, laps ? [{ driver_number: 1, lap_number: 1, lap_duration: 97.2, date_start: at(3) }] : []],
    [/openf1.*\/team_radio/, radio ? [{ driver_number: 1, date: at(10), recording_url: 'https://example.test/a.mp3' }] : []],
    [/2026\/1\/results/, results ? races({ Results: [RESULT] }) : { MRData: { total: '0', RaceTable: { Races: [] } } }],
    [/2026\/1\/(qualifying|sprint)/, { MRData: { total: '0', RaceTable: { Races: [] } } }],
    [/2026(\/1)?\.json/, races()],
  ];
}

// ── What is final and for how long ───────────────────────────────────────────

const OLD = 7 * DAY + HOUR;
const RECENT = 7 * DAY - 6 * HOUR; // More room here, because the clock runs fast during a test

const LIFETIMES: [name: string, startedAgo: number, parts: Parameters<typeof race>[1], isComplete: boolean, ttl?: number][] = [
  ['radio of an old race', OLD, {}, true, 30 * 24 * 3600],
  ['radio of a recent race', RECENT, {}, true, 24 * 3600],
  ['radio but no laps of an old race', OLD, { laps: false }, true, 30 * 24 * 3600],
  ['radio but no laps of a recent race', RECENT, { laps: false }, false, 300],
  ['no radio in an old race', OLD, { radio: false }, true, 24 * 3600],
  ['no radio in a recent race', RECENT, { radio: false }, false, 300],
  ['no results of an old race', OLD, { results: false }, false],
  ['no results of a recent race', RECENT, { results: false }, false],
];
for (const [name, startedAgo, parts, isComplete, expectedTtl] of LIFETIMES) {
  test(`highlights: ${name}`, async () => {
    answer(race(startedAgo, parts));
    const { result, ttl } = await recordTtl(HIGHLIGHTS_KEY, () => getRaceHighlights('2026', '1'));
    assert.equal(result?.isComplete, isComplete);
    if (expectedTtl) assert.equal(result?.highlights.length, parts?.radio === false ? 0 : 1);
    assert.equal(ttl, expectedTtl);
  });
}

for (const [name, startedAgo, parts, expectedTtl] of [
  ['everything', RECENT, {}, 24 * 3600],
  ['no radio yet', RECENT, { radio: false }, 300],
  ['no laps yet', RECENT, { laps: false }, 300],
  ['an old race without radio and laps', OLD, { radio: false, laps: false }, 24 * 3600],
] as const) {
  test(`full telemetry: ${name}`, async () => {
    answer(race(startedAgo, parts));
    const { result, ttl } = await recordTtl(SESSION_DATA_KEY, () => getRaceSessionData('2026', '1'));
    assert.equal(result?.isComplete, true);
    assert.equal(ttl, expectedTtl);
  });
}

test('opened before the race, then the results and radio arrive', async () => {
  const start = Date.now() + 3 * MINUTE;
  answer([[/openf1.*\/(drivers|laps|team_radio)/, []], ...race(-3 * MINUTE, { results: false })]);
  assert.equal((await getRaceHighlights('2026', '1'))?.isComplete, false);
  assert.equal((await getRaceSessionData('2026', '1'))?.teamRadio.length, 0);

  mock.timers.tick(6 * MINUTE);
  answer(race(Date.now() - start));
  const small = await getRaceHighlights('2026', '1');
  const full = await getRaceSessionData('2026', '1');
  assert.equal(small?.isComplete, true);
  assert.equal(small?.highlights[0]?.title, 'NORRIS RADIO');
  assert.equal(full?.teamRadio.length, 1);
  assert.deepEqual(full?.highlights, small?.highlights);
});

// ── The right race ───────────────────────────────────────────────────────────

/** An OpenF1 race session, by default at the circuit of round 1. */
const session = (startedAgo: number, extra: object = {}) => ({
  session_key: 1, meeting_key: 1, session_name: 'Race', session_type: 'Race', year: 2026, country_name: 'Bahrain',
  location: 'Sakhir', circuit_short_name: 'Sakhir', date_start: new Date(Date.now() - startedAgo).toISOString(), ...extra,
});
const SPAIN = { country_name: 'Spain', location: 'Barcelona', circuit_short_name: 'Catalunya' };

for (const [name, others] of [
  ['the first race of the season', (ago: number) => [session(ago + 14 * DAY, SPAIN)]],
  ['another race in the same country', (ago: number) => [session(ago + 14 * DAY, { location: 'Manama', circuit_short_name: 'Outer' })]],
  ['another race at the same circuit', (ago: number) => [session(ago + 14 * DAY)]],
  ['another race of the same week elsewhere', (ago: number) => [session(ago + 2 * DAY, SPAIN)]],
  ['its cancelled session', (ago: number) => [session(ago, { is_cancelled: true })]],
] as const) {
  test(`a race OpenF1 does not list is not replaced by ${name}`, async () => {
    answer([[/openf1.*\/sessions/, others(RECENT)], ...race(RECENT)]);
    const { result, ttl } = await recordTtl(HIGHLIGHTS_KEY, () => getRaceHighlights('2026', '1'));
    assert.deepEqual(result, { highlights: [], isComplete: false });
    assert.equal(ttl, undefined);
    assert.equal(await getRaceSessionData('2026', '1'), null);

    await cache.flush('f1:*');
    answer([[/openf1.*\/sessions/, others(OLD)], ...race(OLD)]);
    assert.equal(await getRaceHighlights('2026', '1'), null);
  });
}

test('a race is found among others and cancelled ones, also when it was moved by a day', async () => {
  const cancelled = { is_cancelled: true, session_key: 2 };
  answer([
    [/openf1.*\/sessions/, [
      session(OLD + 21 * DAY, { ...SPAIN, ...cancelled }),
      session(OLD, cancelled),
      session(OLD - DAY, { session_key: 9472 }),
      session(OLD - 7 * DAY, { ...SPAIN, session_key: 3 }),
    ]],
    ...race(OLD),
  ]);
  assert.equal((await getRaceSessionData('2026', '1'))?.sessionKey, 9472);
});

// ── Cache keys ───────────────────────────────────────────────────────────────

test('a complete race is answered from its one small key', async () => {
  answer(race(OLD));
  const keys = record();
  await withServer(async (get) => {
    const first = await get('/race/2026/1/highlights');
    assert.equal(first.status, 200);
    const body = (await first.json()) as { season: string; round: string; highlights: { driverId: string }[] };
    assert.deepEqual(Object.keys(body).sort(), ['highlights', 'round', 'season']);
    assert.equal(body.season, '2026');
    assert.equal(body.round, '1');
    assert.equal(body.highlights[0].driverId, 'norris');

    keys.reads.length = 0;
    const second = await get('/race/2026/1/highlights');
    assert.deepEqual(await second.json(), body);
    assert.deepEqual(keys.reads, [HIGHLIGHTS_KEY]);
  });
  assert.deepEqual(keys.writes.filter((key) => /session_data|laps|team_radio/.test(key)), []);
});

test('01 and 1 share one copy', async () => {
  answer(race(OLD));
  await getRaceHighlights('2026', '1');
  const keys = record();
  assert.equal((await getRaceHighlights('2026', '01'))?.highlights.length, 1);
  assert.deepEqual(keys.reads, [HIGHLIGHTS_KEY]);
});

for (const key of ['f1:swr:openf1:race:2026:1', 'f1:openf1:session_data:v14:2026:1']) {
  test(`race data stored by the code that guessed sessions is not served (${key})`, async () => {
    answer(race(OLD));
    await cache.set(key, { sessionKey: 1, laps: [{}], teamRadio: [{}], isComplete: true }, 24 * 3600);
    await withServer(async (get) => {
      const body = (await (await get('/race/2026/1')).json()) as { sessionKey: number };
      assert.equal(body.sessionKey, 9472);
    });
  });
}

// ── Driver numbers ───────────────────────────────────────────────────────────

const DRIVERS_DOWN: Routes[number] = [/openf1.*\/drivers/, 403];

for (const [name, body] of [['403', 403], ['404', 404], ['an empty list', []]] as const) {
  test(`drivers answered with ${name}: a race with results fails and stores no fallback numbers`, async () => {
    answer([[/openf1.*\/drivers/, body], ...race(OLD)]);
    const keys = record();
    await assert.rejects(getRaceHighlights('2026', '1'), /drivers/i);
    await assert.rejects(getRaceSessionData('2026', '1'), /drivers/i);
    assert.deepEqual(keys.writes.filter((key) => /highlights|session_data|driver_map/.test(key)), []);
  });

  test(`drivers answered with ${name}: full telemetry without results uses fallback numbers, unstored`, async () => {
    answer([[/openf1.*\/drivers/, body], ...race(HOUR, { results: false })]);
    const keys = record();
    assert.equal((await getRaceSessionData('2026', '1'))?.laps[0].driverId, 'max_verstappen');
    assert.deepEqual(keys.writes.filter((key) => /session_data|driver_map/.test(key)), []);
  });
}

for (const [name, load] of [['highlights', getRaceHighlights], ['full telemetry', getRaceSessionData]] as const) {
  test(`${name}: one load asks for the drivers once`, async () => {
    answer(race(OLD));
    const stubbed = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (input, init) => {
      if (/openf1.*\/drivers/.test(String(input))) requests++;
      return stubbed(input, init);
    };
    await load('2026', '1');
    assert.equal(requests, 1);
  });
}

test('live timing keeps the fallback numbers when the driver list fails', async () => {
  answer([DRIVERS_DOWN]);
  assert.equal((await buildDriverMap(9472)).get(1), 'max_verstappen');
});

test('fallback numbers stored by live timing do not reach a race page', async () => {
  answer([DRIVERS_DOWN]);
  await buildDriverMap(9472); // Stores the fallback numbers
  answer(race(OLD));
  assert.equal((await getRaceHighlights('2026', '1'))?.highlights[0].driverId, 'norris');
  assert.equal((await getRaceSessionData('2026', '1'))?.laps[0].driverId, 'norris');
});

// ── Answers of the routes ────────────────────────────────────────────────────

const HIGHLIGHTS = '/race/2026/1/highlights';

test('highlights of an incomplete race are refused and not cached', async () => {
  for (const parts of [{ results: false }, { radio: false }]) {
    await cache.flush('f1:*');
    answer(race(HOUR, parts));
    await withServer(async (get) => {
      const res = await get(HIGHLIGHTS);
      assert.equal(res.status, 503);
      assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    });
  }
});

test('highlights do not exist before 2023', async () => {
  answer([]);
  await withServer(async (get) => assert.equal((await get('/race/2022/1/highlights')).status, 404));
});

test('a race OpenF1 does not list yet is incomplete, an old or unknown one does not exist', async () => {
  await withServer(async (get) => {
    answer([NO_SESSION, ...race(RECENT)]);
    assert.equal((await get(HIGHLIGHTS)).status, 503);
    assert.equal((await get('/race/2026/9/highlights')).status, 404);
    await cache.flush('f1:*');
    answer([NO_SESSION, ...race(OLD)]);
    assert.equal((await get(HIGHLIGHTS)).status, 404);
  });
});

test('a failed session list is an error, not a missing race', async () => {
  answer([[/openf1.*\/sessions/, 500], ...race(OLD)]);
  await withServer(async (get) => assert.equal((await get(HIGHLIGHTS)).status, 500));
});

test('a failed schedule is an error and no session is guessed from it', async () => {
  answer([[/2026\.json/, 403], ...race(OLD)]);
  const keys = record();
  await withServer(async (get) => assert.equal((await get(HIGHLIGHTS)).status, 500));
  assert.deepEqual(keys.writes.filter((key) => key.includes('session_map')), []);
});

test('the full answer refuses an incomplete race only when asked to be strict', async () => {
  answer(race(HOUR, { results: false }));
  await withServer(async (get) => {
    const strict = await get('/race/2026/1?strict=1');
    assert.equal(strict.status, 503);
    assert.match(strict.headers.get('cache-control') ?? '', /no-store/);
    assert.equal((await get('/race/2026/1')).status, 200);
    await cache.flush('f1:*');
    answer(race(HOUR));
    assert.equal((await get('/race/2026/1?strict=1')).status, 200);
  });
});

const maxAge = (res: Response) => /max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1];

for (const [name, startedAgo, parts, strictStatus, seconds] of [
  ['nothing', RECENT, {}, 200, '86400'],
  ['radio', RECENT, { radio: false }, 200, '300'],
  ['laps', RECENT, { laps: false }, 503, '300'],
  ['radio and laps of an old race', OLD, { radio: false, laps: false }, 200, '86400'],
] as const) {
  test(`the full answer with results, missing: ${name}`, async () => {
    answer(race(startedAgo, parts));
    await withServer(async (get) => {
      // Twice, because the second answer can come from another copy
      for (let i = 0; i < 2; i++) {
        const plain = await get('/race/2026/1');
        assert.equal(plain.status, 200);
        assert.equal(maxAge(plain), seconds);
        const strict = await get('/race/2026/1?strict=1');
        assert.equal(strict.status, strictStatus);
        if (strictStatus === 503) assert.match(strict.headers.get('cache-control') ?? '', /no-store/);
        else assert.equal(maxAge(strict), seconds);
      }
    });
  });
}

test('the full answer shows late radio and laps within minutes', async () => {
  const start = Date.now() - HOUR;
  answer(race(HOUR, { radio: false, laps: false }));
  await withServer(async (get) => {
    await get('/race/2026/1');
    mock.timers.tick(6 * MINUTE);
    answer(race(Date.now() - start));
    const body = (await (await get('/race/2026/1')).json()) as { laps: unknown[]; teamRadio: unknown[] };
    assert.equal(body.laps.length, 1);
    assert.equal(body.teamRadio.length, 1);
  });
});

test('the full answer of a race OpenF1 does not list yet', async () => {
  await withServer(async (get) => {
    answer([NO_SESSION, ...race(RECENT)]);
    assert.equal((await get('/race/2026/1')).status, 404);
    assert.equal((await get('/race/2026/1?strict=1')).status, 503);
    await cache.flush('f1:*');
    answer([NO_SESSION, ...race(OLD)]);
    assert.equal((await get('/race/2026/1?strict=1')).status, 404);
  });
});

test('malformed addresses are refused without a request', async () => {
  let requests = 0;
  answer([]);
  const stubbed = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!String(input).includes('127.0.0.1')) requests++;
    return stubbed(input, init);
  }) as typeof fetch;
  cleanups.push(() => void (globalThis.fetch = stubbed));
  await withServer(async (get) => {
    for (const path of ['/race/%/1', '/session/%/1', '/race/%/1/highlights', '/sessions/%']) {
      for (const season of ['2026x', '02026', '2026.5', 'NaN', '1949', '2028']) {
        const res = await get(path.replace('%', season));
        assert.equal(res.status, 400, `${path} ${season}`);
        assert.deepEqual(await res.json(), {
          error: `Invalid season: ${season}. Season must be a 4-digit year between 1950 and 2027.`,
        });
      }
    }
    for (const path of ['/race/2026/%', '/session/2026/%', '/race/2026/%/highlights']) {
      for (const round of ['1x', '0', '-1', '01', 'x', '1.5']) {
        const res = await get(path.replace('%', round));
        assert.equal(res.status, 400, `${path} ${round}`);
        assert.deepEqual(await res.json(), { error: 'Invalid round parameter. Must be a positive integer.' });
      }
    }
    for (const list of ['drivers', 'stints', 'weather', 'race_control']) {
      const res = await get(`/${list}/9472x`);
      assert.equal(res.status, 400, list);
      assert.deepEqual(await res.json(), { error: 'Invalid sessionKey: 9472x' });
    }
  });
  assert.equal(requests, 0);
});

test('valid addresses before OpenF1 keep their answers', async () => {
  await withServer(async (get) => {
    for (const path of ['/race/2022/1', '/session/2022/1', '/race/2022/1/highlights', '/sessions/2022']) {
      assert.equal((await get(path)).status, 404, path);
    }
    const res = await get('/race/2022/1');
    assert.deepEqual(await res.json(), {
      error: 'OpenF1 telemetry is only available for 2023+ seasons (requested season: 2022).',
    });
  });
});

test('whether data can grow is answered without a request when the season or round is no number', async () => {
  const asked: string[] = [];
  answer([]);
  const stubbed = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0]) => {
    asked.push(String(input));
    return stubbed(input);
  }) as typeof fetch;
  cleanups.push(() => void (globalThis.fetch = stubbed));
  assert.equal(await canRaceDataGrow('2026x', '1', null), false);
  assert.equal(await canRaceDataGrow('2026', 'x', null), false);
  assert.deepEqual(asked, []);
});
