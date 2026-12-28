import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import {
  BACKGROUND_REQUESTS_PER_HOUR,
  backgroundRequestsLeft,
  resetBackgroundBudget,
  runInBackground,
  spendBackgroundRequest,
  spentBackgroundRequests,
} from '../src/services/background';
import { cache, connectRedis } from '../src/services/cache';
import { currentProfiles, jolpicaFetch } from '../src/services/jolpica';
import { runRefresh } from '../src/services/refresh';
import { corePaths, markOutdated, MARK_DELAY_MS, openPages, siteVersion } from '../src/services/refresh/site';
import { loadState, saveState, type RefreshState } from '../src/services/refresh/state';
import { clearRaceCalendars } from '../src/utils/season';
import { FakeUpstash } from './fake-upstash';
import { jolpicaLap, openF1Lap, SECRET, SITE, World } from './refresh-world';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PROFILE_REQUEST = /ergast\/f1\/(drivers|constructors)\//;

let world: World;
let clock: NodeJS.Immediate;
let output: string[] = [];

// Mocked timers driven at full speed. The clock only moves forward, because the request queues remember it.
before(() => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2027-03-01T12:00:00Z') });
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
});
beforeEach(async () => {
  mock.timers.tick(2 * HOUR);
  await start();
});
afterEach(() => world.uninstall());

async function start(): Promise<void> {
  resetBackgroundBudget();
  clearRaceCalendars();
  await cache.flush('f1:*');
  output = [];
  world = new World();
  world.install();
}

/** Moves the clock to the next call of the cron job. */
async function nextRun(after = 10 * MINUTE): Promise<void> {
  mock.timers.tick(after);
  world.clearLog();
  output = [];
  await runRefresh();
}

/** Changes the stored state, as if earlier runs had left it so. */
async function patchState(patch: Partial<RefreshState>): Promise<void> {
  await saveState({ ...(await loadState()), ...patch });
}

/** One run that learns the present data, with all profiles done and the site warmed. The next run then sees only what changes. */
async function settle(): Promise<void> {
  world.failing = [{ match: PROFILE_REQUEST, status: 400 }];
  await runRefresh();
  world.failing = [];
  const { standings } = await loadState();
  assert.ok(standings, `the first run did not finish: ${output.slice(-5).join('\n')}`);
  await patchState({
    profiles: { standings, done: [], isComplete: true },
    warming: { version: world.version, next: 0, isComplete: true },
  });
  resetBackgroundBudget();
  world.clearLog();
}

/** Round 1 is two weeks old, round 2 ended an hour ago without results so far, round 3 is a week ahead. */
async function afterRace(): Promise<void> {
  world.schedule(-14 * 24, -3, 7 * 24);
  world.finish('1');
  world.setStandings('1', 25, 18);
  await settle();
}

/** Between races, all known. */
async function betweenRaces(): Promise<void> {
  world.schedule(-10 * 24, 10 * 24);
  world.finish('1');
  world.setStandings('1', 25, 18);
  await settle();
}

const publishRound2 = () => {
  world.finish('2', 'hamilton');
  world.setStandings('2', 43, 43);
};
const scopes = () => world.marks.map(({ body }) => body.scope);
const marksOf = (scope: string) => world.marks.filter(({ body }) => body.scope === scope).map(({ body }) => body);
const coreRounds = () => marksOf('core').map(({ rounds }) => rounds);
const stateNow = () => loadState();

// ── The site ─────────────────────────────────────────────────────────────────

test('the pages of the core stage are opened in a fixed order', () => {
  assert.deepEqual(corePaths('2027', ['5']), [
    '/',
    '/standings',
    '/2027/standings',
    '/2027/calendar/5',
    '/calendar/5',
    '/calendar',
    '/2027/calendar',
    '/head-to-head',
    '/2027/head-to-head',
    '/reliability',
    '/2027/reliability',
    '/constructors',
    '/2027/constructors',
  ]);
});

describe('requests to the site', () => {
  test('the first address of FRONTEND_URL is used, and the secret travels only in the header', async () => {
    process.env['FRONTEND_URL'] = ` ${SITE}/ , https://other.test`;
    await markOutdated({ scope: 'profiles', drivers: ['norris'], teams: [] });
    assert.equal(await siteVersion(), 'v1');
    await openPages(['/standings']);
    assert.deepEqual(world.marks.map(({ body, secret }) => ({ body, secret })), [
      { body: { scope: 'profiles', drivers: ['norris'], teams: [] }, secret: SECRET },
    ]);
    assert.equal(world.marks[0].redirect, 'error', 'a redirect could take the secret to another host');
    assert.deepEqual(world.opened.map(({ path, secret }) => ({ path, secret })), [{ path: '/standings', secret: null }]);
  });

  test('any answer but 2xx is an error for a mark and for the version', async () => {
    for (const status of [400, 401, 500]) {
      world.siteStatus = status;
      await assert.rejects(markOutdated({ scope: 'core', season: '2027', rounds: [] }), new RegExp(String(status)));
      await assert.rejects(siteVersion(), new RegExp(String(status)));
    }
  });

  test('a page that fails does not stop the others', async () => {
    world.siteStatus = 500;
    assert.deepEqual(await openPages(['/a', '/b']), ['/a', '/b'], 'the pages that failed');
    assert.deepEqual(world.opened.map(({ path }) => path), ['/a', '/b']);
    assert.ok(output.some((line) => line.includes('/a') && line.includes('500')));
  });

  test('a silent site does not hold up the run', async () => {
    world.failing = [{ match: /site\.test/, status: 'hangs' }];
    const begun = Date.now();
    await openPages(['/a', '/b']);
    await assert.rejects(markOutdated({ scope: 'core', season: '2027', rounds: [] }));
    assert.deepEqual(world.opened.map(({ path }) => path), ['/a', '/b']);
    assert.ok(Date.now() - begun < 2 * MINUTE, 'three requests ended within two minutes');
  });

  test('the secret is in no error, not even when it cannot be sent', async () => {
    process.env['REFRESH_SECRET'] = 'top\nsecret';
    const error = await markOutdated({ scope: 'core', season: '2027', rounds: [] }).catch((err: Error) => err);
    assert.ok(error instanceof Error);
    assert.doesNotMatch(`${error.message} ${error.stack} ${JSON.stringify(error)}`, /top|secret/);
  });
});

test('without a secret or an address nothing is requested, and it is logged once', async () => {
  world.schedule(-3, 7 * 24);
  for (const name of ['REFRESH_SECRET', 'FRONTEND_URL', 'REFRESH_SECRET']) {
    world.install();
    delete process.env[name];
    await runRefresh();
  }
  assert.deepEqual(world.log, []);
  assert.equal(output.filter((line) => line.includes('REFRESH_SECRET')).length, 1);
});

// ── Detection ────────────────────────────────────────────────────────────────

test('between races a run asks for no results and no standings', async () => {
  await betweenRaces();
  await nextRun();
  assert.deepEqual(world.requests.filter((path) => path !== `/${world.season}`), []);
  assert.deepEqual(world.marks, []);
});

test('new results cause one refresh, the same answers none, changed standings one more', async () => {
  await afterRace();
  await nextRun();
  assert.deepEqual(scopes(), [], 'no results yet');

  world.finish('2', 'hamilton');
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
  assert.equal(marksOf('core')[0].season, world.season);

  await nextRun();
  assert.deepEqual(marksOf('core'), [], 'the same answers');

  world.setStandings('2', 43, 43);
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']], 'the standings after round 2 are renewed too');
  await nextRun();
  assert.deepEqual(marksOf('core'), []);
});

test('results corrected without a change of the standings cause one refresh', async () => {
  await afterRace();
  publishRound2();
  await nextRun();
  world.results[`${world.season}:2`][1].positionText = 'D';
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
  await nextRun();
  assert.deepEqual(marksOf('core'), []);
});

test('detection sends at most five requests with a sprint, a qualifying and pending standings', async () => {
  world.schedule(-14 * 24, 22);
  world.addSprint('2', -6);
  world.finish('1');
  world.setStandings('1', 25, 18);
  await settle();
  await nextRun(7 * HOUR); // the cached schedule has expired too
  assert.ok(world.requests.length >= 4, 'both standings and both sessions were asked for');
  assert.ok(world.requests.length <= 5, world.requests.join('\n'));
});

test('detection sends at most five requests with laps and pit stops pending, also when they fail', async () => {
  await afterRace();
  publishRound2();
  await nextRun();
  await nextRun();
  assert.deepEqual(world.requests.filter((path) => /laps|pitstops/.test(path)), [
    `/${world.season}/2/laps?limit=1`,
    `/${world.season}/2/pitstops?limit=1`,
  ]);
  assert.ok(world.requests.length <= 5, world.requests.join('\n'));
  world.failing = [{ match: /ergast/, status: 500 }];
  await nextRun();
  assert.ok(world.requests.length <= 5, world.requests.join('\n'));
});

test('one session that cannot be read does not hide the results of another', async () => {
  world.schedule(-14 * 24, 22);
  world.addSprint('2', -6);
  world.finish('1');
  world.setStandings('1', 25, 18);
  await settle();
  world.qualifying[`${world.season}:2`] = [{ position: '1', Driver: { driverId: 'norris' }, Constructor: { constructorId: 'mclaren' } }];
  world.failing = [{ match: /sprint\.json$/, status: 500 }];
  await nextRun(); // the core stage needs the failing address too, so only the attempt is visible
  assert.ok(world.requests.some((path) => path.endsWith('/2/qualifying')));
  assert.deepEqual(world.marks, []);
  world.failing = [];
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
});

test('sessions without results are asked for first, then the newest', async () => {
  world.schedule(-14 * 24, 22);
  world.addSprint('2', -6);
  world.finish('1');
  world.setStandings('1', 25, 18);
  await settle();
  const entry = { position: '1', Driver: { driverId: 'norris' }, Constructor: { constructorId: 'mclaren' } };
  const asked = () => world.requests.filter((path) => /^\/\d+\/2\/(sprint|qualifying)$/.test(path)).slice(0, 2);
  world.qualifying[`${world.season}:2`] = [entry];
  await nextRun();
  await nextRun();
  assert.deepEqual(asked(), [`/${world.season}/2/sprint`, `/${world.season}/2/qualifying`]);
  world.sprint[`${world.season}:2`] = [entry];
  await nextRun();
  await nextRun();
  assert.deepEqual(asked(), [`/${world.season}/2/qualifying`, `/${world.season}/2/sprint`]);
});

// ── Core stage ───────────────────────────────────────────────────────────────

test('the backend already gives the new data when the site is told', async () => {
  await afterRace();
  world.pitStops = [{ driverId: 'norris', stop: '1', lap: '10', time: '15:20:00', duration: '22.1' }];
  const season = world.season;
  const history = `/api/reliability/constructor/mclaren?season=${season}`;
  const addresses = [
    `/api/standings/drivers?season=${season}`,
    `/api/standings/constructors?season=${season}`,
    `/api/standings/drivers?season=${season}&round=2`,
    `/api/races/next`,
    `/api/races/${season}/2`,
    `/api/head-to-head/${season}`,
    `/api/reliability/${season}`,
    history,
  ];
  // Old copies everywhere, as visitors leave them. Just before the run, so that none expires on its own.
  mock.timers.tick(10 * MINUTE);
  for (const address of addresses) await world.visit(address);
  const old = await world.visit(history);
  assert.equal(old.body.activeSeasonDetails.rounds.length, 1);

  publishRound2();
  const seen: Record<string, any> = {};
  world.onMark = async ({ scope }) => {
    if (scope !== 'core') return;
    for (const address of addresses) seen[address] = (await world.visit(address)).body;
  };
  await nextRun(0);

  const [drivers, teams, round, next, race, battles, reliability] = addresses.map((address) => seen[address]);
  assert.equal(drivers.standings[0].points, '43');
  assert.equal(drivers.championship.completedRounds, 2);
  assert.equal(teams.standings[0].points, '43');
  assert.equal(teams.championship.completedRounds, 2);
  assert.equal(round.standings[1].points, '43');
  assert.equal(next.round, '3');
  assert.equal(race.Results[0].Driver.driverId, 'hamilton');
  assert.equal(battles.completedRaces, 2);
  assert.equal(reliability.completedRaces, 2);
  assert.equal(seen[history].activeSeasonDetails.rounds.length, 2);
  // The copy inside the service, not only the one of the route
  assert.equal((await cache.get<any>(`f1:race:${season}:2`)).Results[0].Driver.driverId, 'hamilton');
});

for (const [name, match] of [
  ['next race', /current\/next/],
  ['title status', /driverStandings\.json$/],
  ['head-to-head', /qualifying\.json\?/],
  ['driver list', /\/drivers\.json/],
] as const) {
  test(`a failed request (${name}) leaves the old values and marks nothing, and the next run tries again`, async () => {
    await afterRace();
    const address = `/api/standings/constructors?season=${world.season}`;
    await world.visit(address);
    publishRound2();
    const before = await stateNow();
    // The first standings request is the check itself. It has to pass, or there would be nothing to refresh.
    let seen = 0;
    const isTitle = name === 'title status';
    const stubbed = globalThis.fetch;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      match.test(String(input)) && (!isTitle || ++seen > 2)
        ? Promise.resolve(new Response(null, { status: 400 }))
        : stubbed(input, init)) as typeof fetch;
    await nextRun();
    globalThis.fetch = stubbed;
    assert.deepEqual(marksOf('core'), []);
    assert.deepEqual((await stateNow()).sessions, before.sessions);
    assert.equal((await stateNow()).standings, before.standings);
    assert.ok((await world.visit(address)).body.standings.length > 0);

    await nextRun();
    assert.deepEqual(coreRounds(), [['2']]);
  });
}

test('the site refuses the mark: nothing is remembered and the next run tries again', async () => {
  await afterRace();
  publishRound2();
  const before = await stateNow();
  world.markStatus = 500;
  await nextRun();
  assert.ok(world.log.includes('mark'));
  assert.deepEqual(world.opened, []);
  // That the laps were asked for is noted apart, and so are the requests of this hour and the failure
  const apart = { details: {}, spentAt: [], core: undefined };
  assert.deepEqual({ ...(await stateNow()), ...apart }, { ...before, ...apart });
  world.markStatus = 200;
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
});

test('a site that does not answer costs only the look for changes, and the refresh follows when it is back', async () => {
  await afterRace();
  publishRound2();
  world.laps = [jolpicaLap(1)];
  const before = await stateNow();
  world.siteStatus = 503;
  for (let run = 0; run < 18; run++) {
    await nextRun();
    assert.ok(world.requests.length <= 5, world.requests.join('\n'));
    assert.equal(world.log.filter((line) => line === 'version').length, 1);
    assert.ok(!world.log.includes('mark'));
    assert.ok(!output.some((line) => line.includes('Core') || line.includes(SECRET)), output.join('\n'));
  }
  assert.deepEqual((await stateNow()).sessions, before.sessions);
  world.siteStatus = 200;
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
  assert.equal(world.log.filter((line) => line === 'version').length, 1);
  assert.ok(world.log.indexOf('version') < world.log.indexOf('jolpica /current/next'));
});

test('a run without work asks the site only for its version', async () => {
  await afterRace();
  await nextRun();
  assert.ok(world.requests.length > 0, 'the check itself ran');
  assert.deepEqual(world.log.filter((line) => !line.startsWith('jolpica ')), ['version']);
});

// Counted from the start of the run, so that the check itself gets the older data
for (const [name, match, count] of [
  ['the driver list', /^\/\d+\/drivers/, 1],
  ['head-to-head', /^\/\d+\/qualifying\?/, 1],
  ['reliability', /^\/\d+\/results\?/, 1],
  ['the latest standings', /^\/\d+\/driverStandings/, 2],
  ['the race', /^\/\d+\/2\/qualifying/, 1],
  ['the standings after the race', /^\/\d+\/2\/driverStandings/, 1],
  ['the next race', /^\/current\/next/, 1],
] as const) {
  test(`results in parts: the rest arrives with the request for ${name}, and in the end every page has it`, async () => {
    await afterRace();
    const { season } = world;
    publishRound2();
    // In one team, so that head-to-head has a pair only when both are there
    const complete = world.results[`${season}:2`];
    for (const entry of complete) entry.Constructor = { constructorId: 'mclaren', name: 'mclaren' };
    world.results[`${season}:2`] = complete.slice(0, 1);
    world.setStandings('2', 43, 18);
    let seen = 0;
    world.onJolpica = (path) => {
      if (!match.test(path) || ++seen !== count) return;
      world.results[`${season}:2`] = complete;
      world.setStandings('2', 43, 43);
    };
    // What the pages are built from
    let shown: any;
    world.onMark = async ({ scope }) => {
      if (scope !== 'core') return;
      const read = async (path: string) => (await world.visit(path)).body;
      shown = {
        race: (await read(`/api/races/${season}/2`)).Results.length,
        pairs: (await read(`/api/head-to-head/${season}`)).teams.length,
        starts: (await read(`/api/reliability/${season}`)).kpis.totalStarts,
        latest: (await read(`/api/standings/drivers?season=${season}`)).standings[1].points,
        afterRace: (await read(`/api/standings/drivers?season=${season}&round=2`)).standings[1].points,
      };
    };
    await nextRun();
    assert.ok(seen >= count, 'the rest arrived during the run');
    await nextRun();
    assert.deepEqual(shown, { race: 2, pairs: 1, starts: 4, latest: '43', afterRace: '43' });
    await nextRun();
    assert.deepEqual(marksOf('core'), []);
  });
}

test('standings that change while another round is refreshed are found by the next run', async () => {
  await afterRace();
  publishRound2();
  world.setStandings('2', 43, 43);
  await nextRun(6 * DAY + 2 * HOUR); // shortly after the qualifying of round 3, which has no results yet
  await nextRun();
  assert.deepEqual(marksOf('core'), []);
  const entry = { position: '1', Driver: { driverId: 'norris' }, Constructor: { constructorId: 'mclaren' } };
  world.qualifying[`${world.season}:3`] = [entry];
  let seen = 0;
  world.onJolpica = (path) => {
    if (path.endsWith('/driverStandings') && ++seen === 2) world.setStandings('2', 43, 40);
  };
  await nextRun();
  assert.deepEqual(coreRounds(), [['3']]);
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']], 'the standings after round 2 have a copy of their own');
});

test('results that the check saw but the load did not get are loaded again', async () => {
  // Old enough to be checked once a day, so the next run asks only if this check does not count
  world.schedule(-14 * 24, -22, 7 * 24);
  world.finish('1');
  world.setStandings('1', 25, 18);
  await settle();
  world.finish('2', 'hamilton');
  let seen = 0;
  const stubbed = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    /\/2\/results\.json/.test(String(input)) && ++seen > 1
      ? Promise.resolve(Response.json({ MRData: { total: '0', RaceTable: { Races: [] } } }))
      : stubbed(input, init)) as typeof fetch;
  await nextRun(DAY);
  assert.ok(seen > 1);
  globalThis.fetch = stubbed;
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
  assert.equal((await world.visit(`/api/races/${world.season}/2`)).body.Results[0].Driver.driverId, 'hamilton');
});

test('unfinished profiles wait while the core stage fails', async () => {
  await afterRace();
  await patchState({ profiles: undefined });
  publishRound2();
  world.failing = [{ match: /current\/next/, status: 400 }];
  await nextRun();
  assert.deepEqual(world.marks, []);
  assert.deepEqual(world.requests.filter((path) => /^\/(drivers|constructors)\//.test(path)), []);
});

test('failing OpenF1 and profile requests do not prevent the core refresh', async () => {
  await afterRace();
  publishRound2();
  world.laps = [jolpicaLap(1)];
  world.failing = [
    { match: /openf1/, status: 500 },
    { match: PROFILE_REQUEST, status: 400 },
  ];
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
  assert.deepEqual(marksOf('profiles'), []);
});

test('no page is opened before the mark has taken effect, in every stage', async () => {
  await afterRace();
  publishRound2();
  world.laps = [jolpicaLap(1)];
  await nextRun();
  assert.deepEqual(new Set(scopes()), new Set(['core', 'details', 'profiles']));
  for (const { path, at } of world.opened) {
    const mark = world.marks.filter((entry) => entry.at <= at).at(-1);
    assert.ok(mark && at - mark.at >= MARK_DELAY_MS, `${path} was opened ${at - (mark?.at ?? at)} ms after the mark`);
  }
});

test('a second call during a run returns at once', async () => {
  await afterRace();
  publishRound2();
  mock.timers.tick(10 * MINUTE);
  world.clearLog();
  let isFirstDone = false;
  const first = runRefresh().then(() => (isFirstDone = true));
  await runRefresh();
  assert.equal(isFirstDone, false);
  await first;
  assert.equal(marksOf('core').length, 1);
});

test('calls that are dropped because a run is still going are logged once', async () => {
  await afterRace();
  publishRound2();
  mock.timers.tick(10 * MINUTE);
  output = [];
  const first = runRefresh();
  await runRefresh();
  await runRefresh();
  await first;
  assert.equal(output.filter((line) => /still going/.test(line)).length, 1);
});

test('a core stage finishes while visitors fill the minute', async () => {
  await afterRace();
  publishRound2();
  let isDone = false;
  const visitors = (async () => {
    while (!isDone) {
      void jolpicaFetch('/current/next').catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  })();
  mock.timers.tick(10 * MINUTE);
  world.clearLog();
  const begun = Date.now();
  world.onMark = () => void (isDone = true);
  const giveUp = new Promise<void>((resolve) => setTimeout(() => ((isDone = true), resolve()), 30 * MINUTE));
  const run = runRefresh();
  await Promise.race([run, giveUp]);
  assert.deepEqual(coreRounds(), [['2']]);
  assert.ok(world.marks[0].at - begun < 15 * MINUTE, `${Math.round((world.marks[0].at - begun) / 1000)} s`);
  await run;
  await visitors;
});

/** The season results come from another address than the race and can be older. */
function hideRound2FromTheSeason(): { show: () => void } {
  const stubbed = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const answer = await stubbed(input, init);
    if (!new RegExp(`f1/${world.season}/results\\.json`).test(String(input))) return answer;
    const body = (await answer.json()) as any;
    body.MRData.RaceTable.Races = body.MRData.RaceTable.Races.filter((race: any) => race.round !== '2');
    return Response.json(body);
  }) as typeof fetch;
  return { show: () => void (globalThis.fetch = stubbed) };
}

test('season results without the new race are not taken as done, and the next run tries again', async () => {
  await afterRace();
  publishRound2();
  const old = hideRound2FromTheSeason();
  await nextRun();
  assert.deepEqual(marksOf('core'), []);
  old.show();
  let completed: number[] = [];
  world.onMark = async ({ scope }) => {
    if (scope !== 'core') return;
    const read = async (path: string) => (await world.visit(`${path}/${world.season}`)).body.completedRaces;
    completed = [await read('/api/head-to-head'), await read('/api/reliability')];
  };
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
  assert.deepEqual(completed, [2, 2]);
});

test('season results that never get the race hold up the core stage three times at most', async () => {
  await afterRace();
  publishRound2();
  hideRound2FromTheSeason();
  const marks: number[] = [];
  for (let run = 0; run < 5; run++) {
    await nextRun(HOUR);
    marks.push(marksOf('core').length);
  }
  assert.deepEqual(marks, [0, 0, 0, 1, 0]);
  // Nor does it start over with the next correction
  world.setStandings('2', 44, 43);
  await nextRun();
  assert.equal(marksOf('core').length, 1);
});

/** Lets the list of a whole season differ from the sessions themselves. */
function changeSeasonList(subject: 'results' | 'qualifying', change: (races: any[]) => any[]): { undo: () => void } {
  const stubbed = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const answer = await stubbed(input, init);
    if (!new RegExp(`f1/${world.season}/${subject}\\.json`).test(String(input))) return answer;
    const body = (await answer.json()) as any;
    body.MRData.RaceTable.Races = change(body.MRData.RaceTable.Races);
    return Response.json(body);
  }) as typeof fetch;
  return { undo: () => void (globalThis.fetch = stubbed) };
}
/** Answers with the list as it is now, whatever changes later. */
function freezeSeasonList(subject: 'results' | 'qualifying'): { undo: () => void } {
  const field = subject === 'results' ? 'Results' : 'QualifyingResults';
  const old = structuredClone(subject === 'results' ? world.results : world.qualifying);
  return changeSeasonList(subject, (races) =>
    races.flatMap((race) => {
      const entries = old[`${race.season}:${race.round}`];
      return entries ? [{ ...race, [field]: entries }] : [];
    })
  );
}
const qualifyingEntry = (driverId: string, position: string, Q3?: string) => ({
  number: position,
  position,
  Driver: { driverId, givenName: driverId, familyName: driverId },
  Constructor: { constructorId: 'mclaren', name: 'mclaren' },
  Q1: '1:20.000',
  ...(Q3 && { Q3 }),
});
/** The qualifying of round 2 ended an hour ago, its race is tomorrow. */
async function afterQualifying(): Promise<void> {
  world.schedule(-14 * 24, 22);
  world.finish('1');
  world.setStandings('1', 25, 18);
  await settle();
}
async function disqualifyInRound2(): Promise<void> {
  Object.assign(world.results[`${world.season}:2`][1], { positionText: 'D', status: 'Disqualified' });
}

test('head-to-head without the new qualifying is not taken as done, and the next run tries again', async () => {
  await afterQualifying();
  const old = freezeSeasonList('qualifying');
  world.qualifying[`${world.season}:2`] = [qualifyingEntry('norris', '1', '1:18.000'), qualifyingEntry('piastri', '2', '1:18.100')];
  await nextRun();
  assert.deepEqual(marksOf('core'), []);
  old.undo();
  let rounds: any[] = [];
  world.onMark = async ({ scope }) => {
    if (scope === 'core') rounds = (await world.visit(`/api/head-to-head/${world.season}`)).body.teams[0]?.rounds;
  };
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
  assert.equal(rounds.find(({ round }) => round === 2)?.qualifying.deltaMs, 100);
});

test('season results with the old classification are not taken as done, and the next run tries again', async () => {
  await afterRace();
  publishRound2();
  await nextRun();
  const old = freezeSeasonList('results');
  await disqualifyInRound2();
  await nextRun();
  assert.deepEqual(marksOf('core'), []);
  old.undo();
  let disqualified = 0;
  world.onMark = async ({ scope }) => {
    if (scope === 'core') disqualified = (await world.visit(`/api/reliability/${world.season}`)).body.kpis.totalDsq;
  };
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
  assert.equal(disqualified, 1);
});

test('a season list that stays old holds up each correction three times at most', async () => {
  await afterRace();
  publishRound2();
  await nextRun();
  freezeSeasonList('results');
  await disqualifyInRound2();
  const marks: number[] = [];
  const countRuns = async (runs: number) => {
    marks.length = 0;
    for (let run = 0; run < runs; run++) {
      await nextRun();
      marks.push(marksOf('core').length);
    }
  };
  await countRuns(5);
  assert.deepEqual(marks, [0, 0, 0, 1, 0]);
  assert.ok((await stateNow()).sessions[`${world.season}:2:race`].hash);
  // Another correction gets tries of its own, because the list may well be renewed for it
  world.results[`${world.season}:2`][0].points = '20';
  await countRuns(4);
  assert.deepEqual(marks, [0, 0, 0, 1]);
});

test('a season list that is newer than the race costs one run at most', async () => {
  await afterRace();
  publishRound2();
  const newer = changeSeasonList('results', (races) =>
    races.map((race) =>
      race.round === '2' ? { ...race, Results: race.Results.map((entry: any) => ({ ...entry, status: 'Engine' })) } : race
    )
  );
  await nextRun();
  assert.deepEqual(marksOf('core'), []);
  newer.undo();
  for (const entry of world.results[`${world.season}:2`]) entry.status = 'Engine';
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
});

test('differences that no page shows do not hold up the core stage', async () => {
  await afterRace();
  publishRound2();
  world.qualifying[`${world.season}:2`] = [qualifyingEntry('norris', '1', '1:18.000'), qualifyingEntry('piastri', '2')];
  changeSeasonList('results', (races) =>
    // Split between two pages, in another order, with and without unused fields and with other forms of a number
    races.flatMap((race) =>
      [...race.Results].reverse().map(({ grid: _, number: __, ...entry }: any) => ({
        ...race,
        Results: [{ ...entry, points: `${entry.points}.0`, Driver: { ...entry.Driver, url: 'x' }, Time: { millis: '1' } }],
      }))
    )
  );
  changeSeasonList('qualifying', (races) =>
    races.map((race) => ({
      ...race,
      QualifyingResults: [...race.QualifyingResults].reverse().map((entry: any) => ({ ...entry, Q2: '', Q3: entry.Q3 ?? '' })),
    }))
  );
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
});

test('a race without classified finishers and one that was cancelled do not hold up the core stage', async () => {
  world.schedule(-14 * 24, -7 * 24, -3, 7 * 24);
  world.finish('1');
  world.setStandings('1', 25, 18);
  await settle();
  world.finish('3', 'hamilton');
  for (const entry of world.results[`${world.season}:3`]) Object.assign(entry, { positionText: 'R', status: 'Engine', laps: '0' });
  world.setStandings('3', 43, 43);
  await nextRun();
  assert.equal(marksOf('core').length, 1, output.slice(-3).join('\n'));
});

/** Runs a refresh and asks for the addresses when the last page of the core stage is opened. Returns what Jolpica was asked. */
async function requestsWhilePagesAreBuilt(addresses: string[]): Promise<string[] | undefined> {
  let requests: string[] | undefined;
  world.onOpen = async (path) => {
    if (path !== `/${world.season}/constructors`) return;
    const before = world.requests.length;
    for (const address of addresses) assert.equal((await world.visit(address)).status, 200, address);
    requests = world.requests.slice(before);
  };
  mock.timers.tick(10 * MINUTE);
  await runRefresh();
  world.onOpen = () => {};
  return requests;
}

test('every page of the core stage finds its data in the cache', async () => {
  await afterRace();
  publishRound2();
  const { season } = world;
  const requests = await requestsWhilePagesAreBuilt([
    '/api/races/next',
    `/api/races/${season}`,
    `/api/races/${season}/2`,
    `/api/standings/drivers?season=${season}`,
    `/api/standings/constructors?season=${season}`,
    `/api/standings/drivers?season=${season}&round=2`,
    `/api/standings/constructors?season=${season}&round=2`,
    `/api/head-to-head/${season}`,
    `/api/reliability/${season}`,
    `/api/constructors?season=${season}`,
    `/api/drivers?season=${season}`,
  ]);
  assert.deepEqual(requests, []);
});

test('after the last race of the season there is no next race', async () => {
  world.schedule(-14 * 24, -3);
  world.finish('1');
  world.setStandings('1', 25, 18);
  await settle();
  // An old copy that still shows the last race
  await cache.set('f1:next-race', world.races[1], 3600);
  await cache.set('f1:swr:races:next', world.races[1], 12 * 3600);
  assert.equal((await world.visit('/api/races/next')).status, 200);
  publishRound2();
  let status = 0;
  world.onMark = async ({ scope }) => {
    if (scope === 'core') status = (await world.visit('/api/races/next')).status;
  };
  await nextRun();
  assert.equal(status, 404);
});

test('once a day the core stage runs without a change, for the latest and the upcoming race', async () => {
  world.schedule(-20 * 24, -10 * 24, 10 * 24, 20 * 24);
  world.finish('1');
  world.finish('2');
  world.setStandings('2', 50, 36);
  await settle();
  await nextRun(DAY - 20 * MINUTE);
  assert.deepEqual(world.marks, [], 'not yet');
  world.races[2].raceName = 'Renamed';
  await nextRun(20 * MINUTE);
  assert.deepEqual(coreRounds(), [['2', '3']]);
  assert.deepEqual(marksOf('profiles'), []);
  const schedule = await world.visit(`/api/races/${world.season}`);
  assert.equal(schedule.body.races[2].raceName, 'Renamed');
  await nextRun();
  assert.deepEqual(world.marks, []);
});

test('standings that changed unnoticed are found by the daily run, which starts the profiles', async () => {
  await betweenRaces();
  world.setStandings('1', 25, 15);
  await nextRun(DAY);
  assert.equal(marksOf('core').length, 1);
  assert.ok(marksOf('profiles').length > 0);
  assert.notEqual((await stateNow()).standings, undefined);
  assert.equal((await stateNow()).profiles?.standings, (await stateNow()).standings);
});

// ── Details ──────────────────────────────────────────────────────────────────

test('late laps and then late radio each refresh the details of that race once', async () => {
  await afterRace();
  const { season } = world;
  const raceStart = Date.parse(`${world.races[1].date}T${world.races[1].time}`);
  // Stored during the race: a part of the laps, for a day
  await cache.set('f1:openf1:laps:102:all', [openF1Lap(1, raceStart)], 86_400);
  await cache.set('f1:openf1:stints:102', [], 86_400);

  publishRound2();
  await nextRun();
  assert.ok(!scopes().includes('details'));
  await nextRun();
  assert.ok(!scopes().includes('details'));

  world.laps = [jolpicaLap(1), jolpicaLap(2)];
  world.pitStops = [{ driverId: 'norris', stop: '1', lap: '1', time: '15:20:00', duration: '22.1' }];
  world.openF1Laps = [1, 2, 3].map((lap) => openF1Lap(lap, raceStart));
  let telemetry: any;
  let laps: any;
  world.onMark = async ({ scope }) => {
    if (scope !== 'details') return;
    laps = (await world.visit(`/api/races/${season}/2/laps`)).body;
    telemetry = (await world.visit(`/api/openf1/race/${season}/2`)).body;
  };
  await nextRun();
  assert.deepEqual(marksOf('details'), [{ scope: 'details', season, round: '2' }]);
  assert.equal(laps.laps.length, 2);
  assert.equal(telemetry.laps.length, 3, 'not the laps stored during the race');
  assert.deepEqual(
    world.opened.map(({ path }) => path).filter((path) => path.includes('calendar')),
    [
      `/${season}/calendar/2`,
      '/calendar/2',
      `/${season}/calendar/2/laps`,
      '/calendar/2/laps',
      `/${season}/calendar/2/pit-stops`,
      '/calendar/2/pit-stops',
    ]
  );

  await nextRun();
  assert.deepEqual(marksOf('details'), []);

  world.radio = [{ driver_number: 4, date: new Date(raceStart + 200_000).toISOString(), recording_url: 'https://x.test/a.mp3' }];
  await nextRun();
  assert.equal(marksOf('details').length, 1);
  assert.equal(telemetry.teamRadio.length, 1);
  assert.deepEqual(world.requests.filter((path) => /laps|pitstops/.test(path)), [], 'the laps are not loaded again');

  await nextRun();
  assert.deepEqual(marksOf('details'), []);
  assert.deepEqual(world.log.filter((line) => line.startsWith('openf1')), [], 'a complete race is not asked about again');
});

const NEXT_RACE_FAILS = [{ match: /current\/next/, status: 400 }];
/** Runs as often as given and says for each run whether the core stage was loaded. */
async function coreAttempts(runs: number, after?: number): Promise<boolean[]> {
  const attempts: boolean[] = [];
  for (let run = 0; run < runs; run++) {
    await nextRun(after);
    attempts.push(output.some((line) => line.includes('[Refresh] Core data')));
  }
  return attempts;
}

test('a core stage that keeps failing waits half an hour from the second failure on, while details keep their turn', async () => {
  await afterRace();
  publishRound2();
  world.failing = NEXT_RACE_FAILS;
  assert.deepEqual(await coreAttempts(2), [true, true]);
  world.laps = [jolpicaLap(1)];
  assert.deepEqual(await coreAttempts(1), [false]);
  assert.deepEqual(scopes(), ['details']);
  assert.deepEqual(await coreAttempts(5), [false, true, false, false, true]);
  world.failing = [];
  assert.deepEqual(await coreAttempts(3), [false, false, true]);
  assert.deepEqual(coreRounds(), [['2']]);
  assert.equal((await stateNow()).core, undefined, 'a success ends the count');
});

for (const [name, change] of [
  ['results', () => world.finish('2', 'norris')],
  ['standings', () => world.setStandings('2', 44, 43)],
] as const) {
  test(`${name} that were not seen at the last failure do not wait`, async () => {
    await afterRace();
    publishRound2();
    world.failing = NEXT_RACE_FAILS;
    assert.deepEqual(await coreAttempts(3), [true, true, false]);
    change();
    assert.deepEqual(await coreAttempts(2), [true, false], 'once, because then they were seen');
    change();
    world.failing = [];
    await disqualifyInRound2();
    await nextRun();
    assert.deepEqual(coreRounds(), [['2']]);
  });
}

test('a core stage that waits is not forgotten when the race is checked only once a day', async () => {
  await afterRace();
  publishRound2();
  await nextRun();
  mock.timers.tick(2 * DAY);
  await patchState({ dailyAt: Date.now() }); // The daily stage must not hide it
  world.setStandings('2', 44, 43);
  world.failing = NEXT_RACE_FAILS;
  assert.deepEqual(await coreAttempts(3), [true, true, false]);
  world.failing = [];
  assert.deepEqual(await coreAttempts(1, 30 * MINUTE), [true]);
  assert.equal(marksOf('core').length, 1);
});

test('old season results and a pause are no failures, so the core stage does not wait after them', async () => {
  await afterRace();
  publishRound2();
  world.failing = [{ match: /current\/next/, status: 429 }];
  assert.deepEqual(await coreAttempts(3), [true, true, true]);
  world.failing = [];
  hideRound2FromTheSeason();
  assert.deepEqual(await coreAttempts(4), [true, true, true, true]);
  assert.deepEqual(coreRounds(), [['2']]);
});

test('while the core stage waits, profiles go on only with the standings that were sent last', async () => {
  await afterRace();
  await patchState({ profiles: undefined });
  // A result that changes no standings
  world.finish('2', 'hamilton');
  world.failing = NEXT_RACE_FAILS;
  await coreAttempts(2);
  assert.deepEqual(marksOf('profiles'), []);
  assert.deepEqual(await coreAttempts(1), [false]);
  assert.ok(marksOf('profiles').length > 0);

  await coreAttempts(2, HOUR + MINUTE);
  world.setStandings('2', 43, 43);
  await nextRun(HOUR);
  assert.deepEqual(await coreAttempts(1), [false]);
  assert.deepEqual(marksOf('profiles'), []);
  assert.deepEqual(world.requests.filter((path) => /^\/(drivers|constructors)\//.test(path)), []);
});

test('standings that changed unnoticed stop the profiles too while the core stage waits', async () => {
  await betweenRaces();
  await patchState({ profiles: undefined, dailyAt: undefined });
  world.setStandings('1', 26, 18);
  world.failing = NEXT_RACE_FAILS;
  assert.deepEqual(await coreAttempts(3), [true, true, false]);
  assert.deepEqual(marksOf('profiles'), []);
});

test('details do not wait for a failing core stage, and OpenF1 does not hold up the laps', async () => {
  await afterRace();
  publishRound2();
  world.laps = [jolpicaLap(1)];
  world.failing = [{ match: /current\/next/, status: 400 }, { match: /openf1/, status: 500 }];
  await nextRun();
  assert.deepEqual(scopes(), ['details']);
});

for (const [name, match] of [
  ['head-to-head', /qualifying\.json\?/],
  ['the standings', /Standings\.json/],
] as const) {
  test(`the pages of the details get the results also when the core stage fails at ${name}`, async () => {
    await afterRace();
    const { season } = world;
    const addresses = [`/api/races/${season}/2`, `/api/races/${season}/2/laps`, `/api/races/${season}/2/pitstops`];
    mock.timers.tick(10 * MINUTE);
    // Copies from before the results
    for (const address of addresses) await world.visit(address);
    publishRound2();
    world.laps = [jolpicaLap(1)];
    world.pitStops = [{ driverId: 'norris', stop: '1', lap: '1', time: '15:20:00', duration: '22.1' }];
    world.failing = [{ match, status: 400 }];
    let answers: any[] = [];
    world.onMark = async () => {
      answers = [];
      for (const address of addresses) answers.push((await world.visit(address)).body);
    };
    await nextRun(0);
    assert.deepEqual(scopes(), ['details']);
    const [race, laps, stops] = answers;
    assert.equal(race.Results?.[0].Driver.driverId, 'hamilton');
    assert.equal(laps.laps?.length, 1);
    assert.equal(stops.pitStops?.length, 1);
  });
}

test('details are not marked when the race comes without results', async () => {
  await afterRace();
  publishRound2();
  await nextRun();
  world.pitStops = [{ driverId: 'norris', stop: '1', lap: '1', time: '15:20:00', duration: '22.1' }];
  // Jolpica takes them back between the check and the load
  world.onJolpica = (path) => {
    if (/\/2\/pitstops\?limit=1$/.test(path)) world.results = {};
  };
  await nextRun();
  assert.ok(world.requests.some((path) => path.endsWith('/2/pitstops?limit=1')));
  assert.deepEqual(marksOf('details'), []);
});

test('details that fail are tried again in the next run, then an hour later, and once a day when the race is no longer new', async () => {
  await afterRace();
  publishRound2();
  world.laps = [jolpicaLap(1)];
  world.failing = [{ match: /\/laps\.json\?limit=100/, status: 400 }];
  const isTried = () => world.requests.some((path) => path.includes('/2/laps?limit=100'));
  await nextRun();
  assert.ok(isTried());
  await nextRun();
  assert.ok(isTried(), 'one failure can be short');
  for (let run = 0; run < 5; run++) {
    await nextRun();
    assert.ok(!isTried(), `run ${run}`);
  }
  await nextRun();
  assert.ok(isTried(), 'after an hour');

  for (const hours of [14, 3, 3, 3]) {
    await nextRun(hours * HOUR);
    assert.ok(!isTried(), 'tried less than a day ago');
  }
  world.failing = [];
  await nextRun(HOUR);
  assert.equal(marksOf('details').length, 1);

  // A success ends the count: the laps of corrected results fail once and come with the next run, although the race is old
  world.finish('2', 'norris');
  await patchState({ dailyAt: 0 });
  await nextRun();
  assert.equal(marksOf('core').length, 1);
  world.failing = [{ match: /\/laps\.json\?limit=100/, status: 400 }];
  await nextRun();
  assert.ok(isTried());
  assert.deepEqual(marksOf('details'), []);
  world.failing = [];
  await nextRun();
  assert.equal(marksOf('details').length, 1);
});

test('a check that cannot ask for the laps does not end the wait after failures', async () => {
  await afterRace();
  publishRound2();
  world.laps = [jolpicaLap(1)];
  const lapsFail = { match: /\/laps\.json\?limit=100/, status: 400 };
  const isTried = () => world.requests.some((path) => path.includes('/2/laps?limit=100'));
  world.failing = [lapsFail];
  await nextRun();
  world.failing = [{ match: /\/laps\.json\?limit=1$/, status: 400 }];
  await nextRun();
  assert.ok(!isTried());
  world.failing = [lapsFail];
  await nextRun();
  assert.ok(isTried());
  await nextRun();
  assert.ok(!isTried(), 'the second failure in a row');
});

test('radio that gives no highlights yet is asked for again, without loading the whole race data', async () => {
  await afterRace();
  const raceStart = Date.parse(`${world.races[1].date}T${world.races[1].time}`);
  const clip = (at: number) => ({ driver_number: 4, date: new Date(at).toISOString(), recording_url: 'https://x.test/a.mp3' });
  publishRound2();
  world.laps = [jolpicaLap(1)];
  world.pitStops = [{ driverId: 'norris', stop: '1', lap: '1', time: '15:20:00', duration: '22.1' }];
  world.openF1Laps = [1, 2, 3].map((lap) => openF1Lap(lap, raceStart));
  world.radio = [clip(raceStart - 2 * HOUR)]; // from another session, so it is left out
  await nextRun();
  assert.equal(marksOf('details').length, 1);
  assert.equal((await stateNow()).details[`${world.season}:2`].openF1, false);

  await nextRun();
  assert.deepEqual(marksOf('details'), []);
  assert.ok(world.log.some((line) => line.startsWith('openf1 /team_radio')));
  assert.deepEqual(world.log.filter((line) => line.startsWith('openf1 /stints')), []);

  world.radio.push(clip(raceStart + 200_000));
  await nextRun();
  assert.equal(marksOf('details').length, 1);
  assert.equal((await stateNow()).details[`${world.season}:2`].openF1, true);
});

test('corrected results reach the laps, which hold the finishing positions', async () => {
  await afterRace();
  const { season } = world;
  publishRound2();
  world.laps = [jolpicaLap(1)];
  world.pitStops = [{ driverId: 'norris', stop: '1', lap: '1', time: '15:20:00', duration: '22.1' }];
  let winner: string | undefined;
  world.onMark = async ({ scope }) => {
    if (scope !== 'details') return;
    const { drivers } = (await world.visit(`/api/races/${season}/2/laps`)).body;
    winner = drivers.find((entry: any) => entry.finishPosition === 1)?.driverId;
  };
  await nextRun();
  assert.equal(winner, 'hamilton');
  // Late enough that a race without news is asked about once a day
  await nextRun(20 * HOUR);
  world.finish('2', 'norris');
  const marked: string[] = [];
  for (let run = 0; run < 3; run++) {
    await nextRun(run ? 10 * MINUTE : DAY + HOUR);
    marked.push(...scopes().filter((scope) => scope !== 'profiles'));
  }
  assert.deepEqual(marked, ['core', 'details']);
  assert.equal(winner, 'norris');

  // Found by the daily core stage, shortly after the race and its details were checked
  world.finish('2', 'hamilton');
  await patchState({ dailyAt: 0 });
  await nextRun();
  assert.equal(marksOf('core').length, 1);
  await nextRun();
  assert.equal(marksOf('details').length, 1);
  assert.equal(winner, 'hamilton');
});

test('a winner who is disqualified later loses the victory on the race page too', async () => {
  await afterRace();
  const { season } = world;
  const raceStart = Date.parse(`${world.races[1].date}T${world.races[1].time}`);
  world.finish('2', 'norris');
  world.setStandings('2', 50, 36);
  world.laps = [jolpicaLap(1)];
  world.pitStops = [{ driverId: 'norris', stop: '1', lap: '1', time: '15:20:00', duration: '22.1' }];
  world.openF1Laps = [1, 2, 3].map((lap) => openF1Lap(lap, raceStart));
  world.radio = [{ driver_number: 4, date: new Date(raceStart + 6 * 90_000).toISOString(), recording_url: 'https://x.test/a.mp3' }];
  world.raceControl = [{ date: new Date(raceStart + 4 * 90_000).toISOString(), category: 'Flag', flag: 'CHEQUERED', message: 'CHEQUERED FLAG', lap_number: 3 }];
  let categories: string[] = [];
  world.onMark = async ({ scope }) => {
    if (scope !== 'details') return;
    const lists = [
      (await world.visit(`/api/openf1/race/${season}/2`)).body.highlights,
      (await world.visit(`/api/openf1/race/${season}/2/highlights`)).body.highlights,
    ];
    categories = lists.flat().map(({ category }: any) => category);
  };
  for (let run = 0; run < 2; run++) await nextRun();
  assert.deepEqual(categories, ['victory', 'victory']);

  world.finish('2', 'hamilton');
  world.results[`${season}:2`][1].positionText = 'D';
  world.results[`${season}:2`][1].status = 'Disqualified';
  world.setStandings('2', 25, 43);
  categories = [];
  for (let run = 0; run < 3; run++) await nextRun();
  assert.equal(categories.length, 2, 'the details were renewed');
  assert.ok(!categories.includes('victory'), categories.join());
});

test('laps loaded while the core stage failed are renewed when the results are corrected before it succeeds', async () => {
  await afterRace();
  publishRound2();
  world.laps = [jolpicaLap(1)];
  world.pitStops = [{ driverId: 'norris', stop: '1', lap: '1', time: '15:20:00', duration: '22.1' }];
  world.failing = [{ match: /current\/next/, status: 400 }];
  await nextRun();
  assert.deepEqual(scopes(), ['details']);
  await nextRun(); // only asks for the radio
  assert.deepEqual(scopes(), []);
  world.finish('2', 'norris');
  world.failing = [];
  let winner: string | undefined;
  const marked: string[] = [];
  world.onMark = async ({ scope }) => {
    if (scope !== 'profiles') marked.push(scope);
    if (scope !== 'details') return;
    const { drivers } = (await world.visit(`/api/races/${world.season}/2/laps`)).body;
    winner = drivers.find((entry: any) => entry.finishPosition === 1)?.driverId;
  };
  for (let run = 0; run < 4; run++) await nextRun();
  assert.deepEqual(marked, ['core', 'details']);
  assert.equal(winner, 'norris');
});

test('laps of corrected results do not wait because OpenF1 failed before', async () => {
  await afterRace();
  const raceStart = Date.parse(`${world.races[1].date}T${world.races[1].time}`);
  publishRound2();
  world.laps = [jolpicaLap(1)];
  world.pitStops = [{ driverId: 'norris', stop: '1', lap: '1', time: '15:20:00', duration: '22.1' }];
  world.openF1Laps = [1, 2, 3].map((lap) => openF1Lap(lap, raceStart));
  await nextRun();
  world.radio = [{ driver_number: 4, date: new Date(raceStart + 200_000).toISOString(), recording_url: 'https://x.test/a.mp3' }];
  world.failing = [{ match: /openf1.*race_control/, status: 500 }];
  await nextRun();
  await nextRun();
  assert.equal((await stateNow()).details[`${world.season}:2`].failures, 2);
  world.finish('2', 'norris');
  await nextRun();
  assert.equal(marksOf('core').length, 1);
  const marked = scopes();
  await nextRun();
  assert.equal([...marked, ...scopes()].filter((scope) => scope === 'details').length, 1);
});

test('a state that does not say from which results the laps are is no reason to load them again', async () => {
  await afterRace();
  publishRound2();
  world.laps = [jolpicaLap(1)];
  world.pitStops = [{ driverId: 'norris', stop: '1', lap: '1', time: '15:20:00', duration: '22.1' }];
  await nextRun();
  const { details } = await stateNow();
  const { laps, pitStops, openF1, checkedAt } = details[`${world.season}:2`];
  await patchState({ details: { [`${world.season}:2`]: { laps, pitStops, openF1, checkedAt } }, dailyAt: 0 });
  const marked: string[] = [];
  const run = async () => {
    await nextRun();
    marked.push(...scopes().filter((scope) => scope !== 'profiles'));
  };
  for (let i = 0; i < 3; i++) await run();
  assert.deepEqual(marked.splice(0), ['core'], 'the daily run');
  world.finish('2', 'norris');
  for (let i = 0; i < 4; i++) await run();
  assert.deepEqual(marked, ['core', 'details'], 'a correction is still found, once');
});

test('results that are not published yet cause no requests for laps', async () => {
  await afterRace();
  world.laps = [jolpicaLap(1)];
  await nextRun();
  assert.deepEqual(world.requests.filter((path) => path.includes('laps')), []);
  assert.deepEqual(world.marks, []);
});

// ── Profiles ─────────────────────────────────────────────────────────────────

const idsOf = (bodies: any[]) => bodies.flatMap(({ drivers, teams }) => [...drivers.map((id: string) => `driver:${id}`), ...teams.map((id: string) => `team:${id}`)]);

/** Stops background work once the condition is met, as if the budget had ended. */
function endBudgetWhen(match: RegExp, count: number): void {
  let seen = 0;
  const stubbed = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (match.test(String(input)) && ++seen === count) spendAll();
    return stubbed(input, init);
  }) as typeof fetch;
}
function spendAll(): void {
  for (let i = 0; i < BACKGROUND_REQUESTS_PER_HOUR; i++) {
    try {
      spendBackgroundRequest();
    } catch {
      return;
    }
  }
}

test('changed standings renew the profiles after the core stage, in small batches of current ids', async () => {
  await afterRace();
  publishRound2();
  const { drivers, teams } = await currentProfiles();
  // A driver who no longer races, seen by a visitor
  await world.visit('/api/drivers/raikkonen');
  let checked = 0;
  world.onMark = async (body) => {
    if (body.scope !== 'profiles' || checked++ > 0) return;
    for (const id of body.drivers) {
      const { body: profile } = await world.visit(`/api/drivers/${id}`);
      if (id === 'hamilton' || id === 'norris') assert.equal(profile.seasonHistory[0].points, '43');
    }
  };
  const done = new Set<string>();
  for (let run = 0; run < 5; run++) {
    await nextRun(HOUR + MINUTE);
    if (run === 0) assert.equal(scopes()[0], 'core');
    for (const body of marksOf('profiles')) {
      const ids = idsOf([body]);
      assert.ok(ids.length >= 1 && ids.length <= 3);
      for (const id of ids) {
        assert.ok(!done.has(id), `${id} was sent twice`);
        done.add(id);
        const [kind, name] = id.split(':');
        assert.ok(world.opened.some(({ path }) => path === `/${kind === 'driver' ? 'drivers' : 'constructors'}/${name}`));
      }
    }
  }
  assert.deepEqual([...done].sort(), [...drivers.map((id) => `driver:${id}`), ...teams.map((id) => `team:${id}`)].sort());
  assert.ok(!done.has('driver:raikkonen'));

  await nextRun();
  assert.deepEqual(world.requests.filter((path) => /^\/(drivers|constructors)\//.test(path)), [], 'nothing is left to do');
});

test('a normal read of each profile gives the new data when its batch is sent', async () => {
  await afterRace();
  await world.visit('/api/drivers/norris');
  await world.visit('/api/constructors/ferrari');
  publishRound2(); // the first win of Ferrari
  const seen: Record<string, any> = {};
  world.onMark = async (body) => {
    for (const id of body.drivers ?? []) seen[id] = (await world.visit(`/api/drivers/${id}`)).body;
    for (const id of body.teams ?? []) seen[id] = (await world.visit(`/api/constructors/${id}`)).body;
  };
  for (let run = 0; run < 4; run++) await nextRun(HOUR + MINUTE);
  assert.equal(seen['norris'].seasonHistory[0].points, '43');
  assert.equal(seen['ferrari'].isIncomplete, false);
});

test('when the budget ends the next run continues with the next profile, also after a restart', async () => {
  await afterRace();
  publishRound2();
  // The fourth profile is the first of the second batch
  endBudgetWhen(/ergast\/f1\/drivers\/[a-z_]+\.json/, 4);
  await nextRun();
  const first = idsOf(marksOf('profiles'));
  assert.equal(first.length, 3);
  assert.deepEqual((await stateNow()).profiles?.done, first);

  // A restart loses the budget and everything in memory except the stored state
  const state = await stateNow();
  await cache.flush('f1:*');
  await saveState(state);
  await nextRun(HOUR + MINUTE);
  const second = idsOf(marksOf('profiles'));
  assert.deepEqual(marksOf('core'), []);
  assert.ok(second.length > 0);
  assert.ok(second.every((id) => !first.includes(id)));
});

test('a restart does not give a new hourly budget', async () => {
  await afterRace();
  publishRound2();
  await nextRun();
  const left = backgroundRequestsLeft();
  assert.ok(left <= 80, `${left} left`);
  const state = await stateNow();
  await cache.flush('f1:*');
  await saveState(state);
  resetBackgroundBudget({ isRestart: true });
  await nextRun();
  assert.ok(backgroundRequestsLeft() <= left, `${backgroundRequestsLeft()} left after the restart`);
  assert.deepEqual(marksOf('profiles'), []);
  // Taken over once: the hour passes as usual
  await nextRun(HOUR);
  assert.ok(marksOf('profiles').length > 0);
});

test('a state from before the budget was stored still works', async () => {
  await afterRace();
  const { spentAt: _, ...old } = (await stateNow()) as any;
  await cache.set('f1:refresh:state:v1', old, 86_400);
  resetBackgroundBudget({ isRestart: true });
  publishRound2();
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
});

for (const [name, prepare] of [
  ['the core stage fails', () => (world.failing = NEXT_RACE_FAILS)],
  ['a pause ends the run', () => (world.failing = [{ match: /current\/next/, status: 429 }])],
  ['the site does not answer', () => (world.siteStatus = 503)],
] as const) {
  test(`the spent requests are stored when ${name}`, async () => {
    // Without a race, whose details would be saved after the core stage
    await afterQualifying();
    world.qualifying[`${world.season}:2`] = [qualifyingEntry('norris', '1')];
    prepare();
    await nextRun();
    const spent = spentBackgroundRequests().length;
    assert.ok(spent >= world.requests.length && world.requests.length > 0);
    assert.equal((await stateNow()).spentAt?.length, spent);
  });
}

for (const spentAt of [{ 0: 1 }, 'text', 5, null, ['text', null]]) {
  test(`stored times that are ${JSON.stringify(spentAt)} do not make a run fail`, async () => {
    await afterRace();
    await cache.set('f1:refresh:state:v1', { ...(await stateNow()), spentAt }, 86_400);
    resetBackgroundBudget({ isRestart: true });
    publishRound2();
    await nextRun();
    assert.deepEqual(coreRounds(), [['2']]);
    assert.ok((await stateNow()).spentAt?.every((time) => typeof time === 'number'));
  });
}

test('a batch is not sent when the budget ends inside it', async () => {
  await afterRace();
  publishRound2();
  endBudgetWhen(/ergast\/f1\/drivers\/[a-z_]+\.json/, 6);
  await nextRun();
  const sent = idsOf(marksOf('profiles'));
  assert.equal(sent.length, 3, 'only the first batch');
  assert.deepEqual((await stateNow()).profiles?.done, sent);
  assert.ok(!output.some((line) => /error/i.test(line) && line.includes('[Refresh]')), 'a pause is not an error');
});

test('profiles leave a part of the budget, so that the next results are not held up for an hour', async () => {
  await afterRace();
  publishRound2();
  await nextRun();
  assert.ok(!(await stateNow()).profiles?.isComplete, 'more profiles than one hour allows');
  assert.ok(backgroundRequestsLeft() > 70, 'about 80 are left, less the last profile');
  world.results[`${world.season}:2`][1].positionText = 'D';
  world.laps = [jolpicaLap(1)];
  await nextRun();
  assert.deepEqual(scopes(), ['core', 'details']);
});

// Different amounts, so that the reserve is reached at different places of a profile
for (const spent of [1, 2, 3, 4]) test(`a profile stops at the reserve, and the complete ones before it are sent (${spent} spent before)`, async () => {
  await afterRace();
  publishRound2();
  for (let i = 0; i < spent; i++) spendBackgroundRequest();
  await nextRun();
  assert.equal(backgroundRequestsLeft(), 80);
  const started = world.requests.filter((path) => /^\/(drivers|constructors)\/[a-z_]+$/.test(path)).length;
  const sent = idsOf(marksOf('profiles')).length;
  assert.ok(sent > 3 && started - sent <= 1, `${started} started, ${sent} sent`);
});

test('the list of profiles stops at the reserve too', async () => {
  await afterRace();
  publishRound2();
  await nextRun();
  // Three weeks later nothing is checked any more, but the list has to be loaded again
  mock.timers.tick(20 * DAY);
  await patchState({ dailyAt: Date.now() });
  resetBackgroundBudget();
  while (backgroundRequestsLeft() > 83) spendBackgroundRequest();
  world.clearLog();
  await runRefresh();
  assert.ok(world.requests.includes(`/${world.season}/drivers?limit=100`), world.requests.join('\n'));
  assert.equal(backgroundRequestsLeft(), 80);
});

test('one profile that cannot be loaded does not hold up the others and is tried again', async () => {
  await afterRace();
  publishRound2();
  const broken = (await currentProfiles()).drivers[1];
  world.failing = [{ match: new RegExp(`f1/drivers/${broken}\\.json`), status: 400 }];
  for (let run = 0; run < 4; run++) {
    await nextRun(HOUR + MINUTE);
    assert.ok(!idsOf(marksOf('profiles')).includes(`driver:${broken}`));
  }
  world.failing = [];
  await nextRun(HOUR + MINUTE);
  assert.deepEqual(idsOf(marksOf('profiles')), [`driver:${broken}`]);
});

test('broken profiles at the front do not block the others, and alone they are tried once an hour', async () => {
  await afterRace();
  publishRound2();
  const { drivers, teams } = await currentProfiles();
  const broken = drivers.slice(0, 3);
  world.failing = [{ match: new RegExp(`f1/drivers/(${broken.join('|')})\\.json`), status: 400 }];
  const sent: string[] = [];
  for (let run = 0; run < 5; run++) {
    await nextRun(HOUR + MINUTE);
    sent.push(...idsOf(marksOf('profiles')));
  }
  const all = [...drivers.map((id) => `driver:${id}`), ...teams.map((id) => `team:${id}`)];
  const expected = all.filter((id) => !broken.some((name) => id === `driver:${name}`));
  assert.deepEqual([...sent].sort(), expected.sort());

  const isTried = () => world.requests.some((path) => /^\/drivers\/[a-z_]+/.test(path));
  await nextRun();
  assert.ok(!isTried());
  assert.deepEqual(world.log.filter((line) => /^(version|mark|open )/.test(line)), ['version'], 'nothing to do');
  world.failing = [];
  await nextRun(HOUR);
  assert.deepEqual(idsOf(marksOf('profiles')).sort(), broken.map((name) => `driver:${name}`).sort());
  assert.ok((await stateNow()).profiles?.isComplete);
});

// ── Slow requests ────────────────────────────────────────────────────────────

test('a run with a slow site ends before the next call of the cron job, and later runs finish the profiles', async () => {
  await afterRace();
  publishRound2();
  world.onOpen = () => new Promise((resolve) => setTimeout(resolve, 15_000));
  const startedAt = Date.now() + 10 * MINUTE;
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
  assert.ok(marksOf('profiles').length > 0, 'some profiles were renewed');
  assert.ok(Date.now() - startedAt < 10 * MINUTE, `the run took ${Math.round((Date.now() - startedAt) / 1000)} s`);
  world.onOpen = () => {};
  for (let run = 0; run < 12 && !(await stateNow()).profiles?.isComplete; run++) await nextRun(30 * MINUTE);
  assert.ok((await stateNow()).profiles?.isComplete);
});

test('a visitor of data that a run is loading gets it at the pace of visitors', async () => {
  await afterRace();
  publishRound2();
  await cache.flush('f1:h2h:*');
  const isLoading = new Promise<void>((resolve) => {
    world.onJolpica = (path) => path === `/${world.season}/results?limit=100&offset=0` && resolve();
  });
  mock.timers.tick(10 * MINUTE);
  const run = runRefresh();
  await isLoading;
  const askedAt = Date.now();
  const { status, body } = await world.visit(`/api/head-to-head/${world.season}`);
  assert.equal(status, 200);
  assert.equal(body.completedRaces, 2);
  assert.ok(Date.now() - askedAt < 2000, `the visitor waited ${Date.now() - askedAt} ms`);
  await run;
});

test('a core stage requests the results of the season once', async () => {
  await afterRace();
  publishRound2();
  world.clearLog();
  await nextRun();
  assert.deepEqual(coreRounds(), [['2']]);
  const beforeMark = world.log.slice(0, world.log.indexOf('mark'));
  const results = beforeMark.filter((line) => line.startsWith(`jolpica /${world.season}/results?`));
  assert.deepEqual(results, [`jolpica /${world.season}/results?limit=100&offset=0`]);
});

// ── Redis ────────────────────────────────────────────────────────────────────

describe('with Redis', () => {
  let redis: FakeUpstash;
  const memory = async () => {
    delete process.env['UPSTASH_REDIS_REST_URL'];
    delete process.env['UPSTASH_REDIS_REST_TOKEN'];
    await connectRedis();
  };
  beforeEach(async () => {
    redis = await FakeUpstash.connect();
    const upstash = globalThis.fetch;
    world.install();
    const upstream = globalThis.fetch;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      String(input).startsWith('https://upstash.test') ? upstash(input, init) : upstream(input, init)) as typeof fetch;
  });
  afterEach(memory);

  test('an idle run costs a few commands', async () => {
    await betweenRaces();
    redis.commands.length = 0;
    await nextRun();
    assert.ok(redis.commands.length <= 3, redis.commands.join('\n'));
  });

  test('the spent requests cost one command, and only when requests were sent', async () => {
    const saves = () => redis.count('SET f1:refresh:state');
    await afterRace();
    publishRound2();
    world.siteStatus = 503;
    redis.commands.length = 0;
    await nextRun();
    assert.equal(saves(), 1);

    world.siteStatus = 200;
    await betweenRaces();
    redis.commands.length = 0;
    await nextRun();
    assert.deepEqual([world.requests.length, saves()], [0, 0]);
  });

  test('Redis that could not be reached at the start holds the refresh up only until it is back', async () => {
    await afterRace();
    publishRound2();
    redis.mode = 'offline';
    await connectRedis();
    assert.equal(cache.isConnected(), false);
    // Visitors are served meanwhile, the second one from memory
    const address = `/api/races/${world.season}/2`;
    for (let visitor = 0; visitor < 2; visitor++) {
      world.clearLog();
      const { status, body } = await world.visit(address);
      assert.equal(status, 200);
      assert.equal(body.Results[0].Driver.driverId, 'hamilton');
    }
    assert.deepEqual(world.requests, []);
    for (let run = 0; run < 2; run++) {
      await nextRun();
      assert.deepEqual(world.log, []);
    }
    redis.mode = 'ok';
    await nextRun();
    assert.deepEqual(coreRounds(), [['2']]);
  });

  test('a late answer from before an outage does not make memory look like Redis, and the refresh comes back', async () => {
    await afterRace();
    publishRound2();
    const stubbed = globalThis.fetch;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let late: Promise<unknown> | undefined;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (/current\/next/.test(String(input)) && !late) {
        late = cache.get('f1:late');
        redis.mode = 'offline';
        await cache.get('f1:fails');
        release();
        await late;
      }
      const answer = await stubbed(input, init);
      if (String(init?.body).includes('f1:late')) await held;
      return answer;
    }) as typeof fetch;
    await nextRun();
    globalThis.fetch = stubbed;
    assert.deepEqual(world.marks, []);
    redis.mode = 'ok';
    await nextRun();
    assert.deepEqual(coreRounds(), [['2']]);
  });

  test('a profile is not sent when Redis was away for a part of its loading', async () => {
    await afterRace();
    publishRound2();
    const stubbed = globalThis.fetch;
    let hadOutage = false;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (/f1\/drivers\/[a-z_]+\/seasons/.test(String(input)) && !hadOutage) {
        hadOutage = true;
        redis.mode = 'offline';
        await cache.get('f1:fails');
        redis.mode = 'ok';
        // The profile is loaded on both sides of the pause of a minute
        await new Promise((resolve) => setTimeout(resolve, 61_000));
        await cache.get('f1:works');
      }
      return stubbed(input, init);
    }) as typeof fetch;
    const { drivers } = await currentProfiles();
    await nextRun();
    globalThis.fetch = stubbed;
    assert.ok(hadOutage);
    const { profiles } = await stateNow();
    assert.ok(!profiles?.done.includes(`driver:${drivers[0]}`) && profiles?.failed?.includes(`driver:${drivers[0]}`));
  });

  test('a run is skipped when the settings of Redis are unusable', async () => {
    await afterRace();
    publishRound2();
    process.env['UPSTASH_REDIS_REST_URL'] = 'not an address';
    await connectRedis();
    await nextRun();
    assert.deepEqual(world.log, []);
  });

  test('nothing is marked while Redis is down, and the refresh follows later', async () => {
    await afterRace();
    publishRound2();
    // Redis fails after the check has found the results
    const stubbed = globalThis.fetch;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (/current\/next/.test(String(input))) redis.mode = 'offline';
      return stubbed(input, init);
    }) as typeof fetch;
    await nextRun();
    globalThis.fetch = stubbed;
    assert.deepEqual(world.marks, []);

    await nextRun();
    assert.deepEqual(world.log, [], 'a run without Redis requests nothing');

    redis.mode = 'ok';
    await nextRun();
    assert.deepEqual(coreRounds(), [['2']]);
  });
});

// ── Winter, last because the clock only moves forward ────────────────────────

test('in winter an empty state gives one core refresh, last season from the cache and all profiles', async () => {
  mock.timers.setTime(Date.parse('2028-01-10T12:00:00Z'));
  await start();
  world.schedule(60 * 24, 67 * 24);
  world.addFinishedSeason('2027');
  const requests = await requestsWhilePagesAreBuilt([
    '/api/races/next',
    '/api/races/2028',
    '/api/races/2028/1',
    '/api/standings/drivers?season=2028',
    '/api/standings/constructors?season=2028',
    '/api/head-to-head/2028',
    '/api/reliability/2028',
    '/api/constructors?season=2028',
    '/api/races/2027',
    '/api/races/2027/1',
    '/api/standings/drivers?season=2027',
    '/api/standings/constructors?season=2027',
    '/api/head-to-head/2027',
    '/api/reliability/2027',
    '/api/constructors?season=2027',
  ]);
  assert.deepEqual(requests, []);
  assert.deepEqual(coreRounds(), [['1']]);
  assert.equal(marksOf('core')[0].season, '2028');

  const sent = idsOf(marksOf('profiles'));
  for (let run = 0; run < 4; run++) {
    await nextRun(HOUR + MINUTE);
    assert.deepEqual(marksOf('core'), []);
    sent.push(...idsOf(marksOf('profiles')));
  }
  assert.ok((await stateNow()).profiles?.isComplete);
  assert.equal(new Set(sent).size, sent.length);
});
