import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import {
  BACKGROUND_REQUESTS_PER_HOUR,
  backgroundRequestCount,
  backgroundRequestsLeft,
  resetBackgroundBudget,
  runInBackground,
  spendBackgroundRequest,
} from '../src/services/background';
import { cache, connectRedis } from '../src/services/cache';
import { currentProfiles } from '../src/services/jolpica';
import { runRefresh } from '../src/services/refresh';
import { loadState, saveState, type RefreshState } from '../src/services/refresh/state';
import { warmingPaths, warmStep } from '../src/services/refresh/warming';
import { clearRaceCalendars } from '../src/utils/season';
import { FakeUpstash } from './fake-upstash';
import { recordCacheKeys } from './helpers';
import { SECRET, World } from './refresh-world';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PROFILE_REQUEST = /ergast\/f1\/(drivers|constructors)\//;

let world: World;
let clock: NodeJS.Immediate;
let output: string[] = [];

// Mocked timers driven at full speed. The clock only moves forward, because the request queues remember it.
before(() => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2027-05-03T12:00:00Z') });
  for (const method of ['log', 'warn', 'error'] as const) {
    mock.method(console, method, (...args: unknown[]) => void output.push(args.map(String).join(' ')));
  }
  const run = () => {
    // No divisor of the 4 seconds between requests. Otherwise a lifetime of 5 minutes ends after exactly 75 requests,
    // in the moment between the last one for a page and the page itself. That gap exists in production too. There it
    // costs an occasional request as a visitor, and the page still gets correct data.
    mock.timers.tick(17);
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

/** The next call of the cron job, by default with a new hour of the budget. */
async function nextRun(after = 10 * MINUTE, hasFullBudget = true): Promise<void> {
  mock.timers.tick(after);
  if (hasFullBudget) resetBackgroundBudget();
  world.clearLog();
  output = [];
  await runRefresh();
}

/** Round 1 is ten days old, round 2 ten days ahead. All results are known, nothing has been warmed. */
async function betweenRaces(): Promise<void> {
  world.schedule(-10 * 24, 10 * 24);
  world.finish('1');
  world.setStandings('1', 25, 18);
  world.addFinishedSeason(String(Number(world.season) - 1));
  await settle();
}

/** One run that refreshes the core data, with all profiles done. */
async function settle(): Promise<void> {
  world.failing = [{ match: PROFILE_REQUEST, status: 400 }];
  await runRefresh();
  world.failing = [];
  const state = await loadState();
  assert.ok(state.standings, output.slice(-5).join('\n'));
  await saveState({ ...state, profiles: { standings: state.standings, done: [], isComplete: true } });
}

async function pathsOf(): Promise<string[]> {
  const { drivers, teams } = await currentProfiles();
  return warmingPaths(world.season, ['1', '2'], ['1'], [
    ...drivers.map((id) => `driver:${id}`),
    ...teams.map((id) => `team:${id}`),
  ]);
}

/** Loses everything but the state, like a restart with a cache that is too old. */
async function dropCache(): Promise<void> {
  const state = await loadState();
  await cache.flush('f1:*');
  await saveState(state);
}

/** Waits for the renewal of stale copies, which goes on after their last reader. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 30_000));

/** Runs until the warming has reached its end and returns everything that was opened. */
async function warmAll(beforeRun: () => Promise<void> = async () => {}): Promise<string[]> {
  const opened: string[] = [];
  for (let run = 0; run < 8; run++) {
    await beforeRun();
    await nextRun();
    opened.push(...world.opened.map(({ path }) => path));
    if ((await loadState()).warming?.isComplete) return opened;
  }
  assert.fail(`not complete after ${opened.length} pages: ${output.slice(-5).join('\n')}`);
}

const openedNow = () => world.opened.map(({ path }) => path);
const spendAllBut = (left: number) =>
  runInBackground(async () => {
    while (backgroundRequestsLeft() > left) spendBackgroundRequest();
  });

/** What the site asks the backend for while it builds a page, read from its `lib/api.ts`, `lib/season.ts` and pages. */
async function buildPage(path: string): Promise<void> {
  const get = async (address: string) => {
    const { status, body } = await world.visit(address);
    assert.ok(status === 200 || status === 404, `${path} got ${status} from ${address}`);
    return status === 200 ? body : null;
  };
  const year = new Date().getFullYear();
  const standings = async (season: string | number) => [
    await get(`/api/standings/drivers?season=${season}&strict=1`),
    await get(`/api/standings/constructors?season=${season}&strict=1`),
  ];
  const resultsSeason = async () =>
    (await get(`/api/standings/drivers?season=${year}&strict=1`)).standings.length > 0 ? year : year - 1;

  const [, given, page, id] = /^(?:\/(\d{4}))?\/([a-z-]*)(?:\/(.+))?$/.exec(path)!;
  if (page === 'drivers' || (page === 'constructors' && id)) {
    assert.equal((await get(`/api/${page}/${id}/current`)).isCurrent, true, path);
    assert.ok(await get(`/api/${page}/${id}?strict=1`));
    if (page === 'constructors') await standings(await resultsSeason());
    return;
  }
  if (page === 'calendar') {
    const season = given ?? ((await get(`/api/races/${year}`)).races.length > 0 ? year : year - 1);
    if (!id) return void (await get(`/api/races/${season}`));
    const race = await get(`/api/races/${season}/${id}`);
    assert.ok(race, path);
    if (race.Results?.length) await get(`/api/openf1/race/${season}/${id}/highlights`);
    return;
  }
  const season = given ?? (await resultsSeason());
  if (page === 'head-to-head' || page === 'reliability') return void (await get(`/api/${page}/${season}`));
  await standings(season);
  if (page === 'constructors') await get(`/api/constructors?season=${season}`);
  if (page === 'standings') await get(`/api/races/${season}`);
  if (page === '' && !(await get('/api/races/next'))) {
    const { races } = await get(`/api/races/${season}`);
    if (races.length > 0) await get(`/api/races/${season}/${races.at(-1).round}`);
  }
}

/** Builds every opened page like the site does. Returns the pages that made the backend ask another API. */
function buildOpenedPages(): string[] {
  const uncovered: string[] = [];
  world.onOpen = async (path) => {
    const before = world.log.length;
    await buildPage(path);
    const asked = world.log.slice(before);
    if (asked.length > 0) uncovered.push(`${path}: ${asked.join(', ')}`);
  };
  return uncovered;
}

// ── The pages ────────────────────────────────────────────────────────────────

test('list pages come first, then races from the current season on, then profiles', () => {
  const paths = warmingPaths('2027', ['1', '2'], ['1', '24'], ['driver:norris', 'team:ferrari']);
  assert.deepEqual(paths, [
    '/',
    '/standings',
    '/2027/standings',
    '/calendar',
    '/2027/calendar',
    '/head-to-head',
    '/2027/head-to-head',
    '/reliability',
    '/2027/reliability',
    '/constructors',
    '/2027/constructors',
    '/2026/standings',
    '/2026/calendar',
    '/2026/head-to-head',
    '/2026/reliability',
    '/2026/constructors',
    '/2027/calendar/1',
    '/calendar/1',
    '/2027/calendar/2',
    '/calendar/2',
    '/2026/calendar/1',
    '/2026/calendar/24',
    '/drivers/norris',
    '/constructors/ferrari',
  ]);
  assert.ok(!paths.some((path) => /\/(laps|pit-stops)$/.test(path)));
});

test('until the new calendar is published, race pages without a season are those of last season', () => {
  const races = warmingPaths('2027', [], ['1'], []).filter((path) => /calendar\/\d/.test(path));
  assert.deepEqual(races, ['/2026/calendar/1', '/calendar/1']);
});

// ── When it runs ─────────────────────────────────────────────────────────────

test('a new version is warmed once, in order, and the same version opens nothing', async () => {
  await betweenRaces();
  const paths = await pathsOf();
  assert.deepEqual(await warmAll(), paths);

  await nextRun();
  assert.deepEqual(world.log.filter((line) => !line.startsWith('jolpica')), ['version']);

  world.version = 'v2';
  assert.deepEqual(await warmAll(), paths);
  assert.equal((await loadState()).warming?.version, 'v2');
  assert.ok(!output.join('\n').includes(SECRET));
  assert.deepEqual(world.marks, [], 'a new page needs no mark');
});

test('a run that refreshed the core data does not warm', async () => {
  await betweenRaces();
  assert.equal((await loadState()).warming, undefined);
  await nextRun(25 * HOUR);
  assert.deepEqual(world.marks.map(({ body }) => body.scope), ['core']);
  assert.ok(!openedNow().some((path) => path.startsWith(`/${Number(world.season) - 1}/`)));
  assert.equal((await loadState()).warming, undefined);
});

test('a site that does not name its version is not warmed, and that is no error', async () => {
  await betweenRaces();
  world.siteStatus = 503;
  await nextRun();
  assert.deepEqual(openedNow(), []);
  assert.equal(world.log.filter((line) => line === 'version').length, 1);
  assert.ok(!output.some((line) => line.includes('The run failed')));
  assert.equal((await loadState()).warming, undefined);
  world.siteStatus = 200;
  await nextRun();
  assert.ok(openedNow().length > 0);
});

test('a version already asked for is not asked for again', async () => {
  await betweenRaces();
  world.clearLog();
  const next = await runInBackground(async () => warmStep(await loadState(), Date.now(), 'v7'));
  assert.equal(next.warming?.version, 'v7');
  assert.ok(!world.log.includes('version'));
});

test('a version that flips back starts the warming again, once in each run', async () => {
  await betweenRaces();
  await warmAll();
  for (const version of ['v2', 'v1', 'v2']) {
    world.version = version;
    await nextRun();
    assert.equal(world.log.filter((line) => line === 'version').length, 1);
    assert.equal(openedNow().filter((path) => path === '/').length, 1);
    assert.equal((await loadState()).warming?.version, version);
  }
});

// ── Data ─────────────────────────────────────────────────────────────────────

test('everything a page asks for is in the cache before it is opened, without telemetry', async () => {
  await betweenRaces();
  const uncovered = buildOpenedPages();
  const keys = recordCacheKeys();
  try {
    // Without old copies, so that every request in the log belongs to the page being built
    await warmAll(dropCache);
  } finally {
    keys.restore();
  }
  assert.deepEqual(uncovered, []);
  assert.ok(keys.writes.some((key) => key.startsWith('f1:openf1:highlights:')));
  assert.deepEqual(keys.writes.filter((key) => /session_data|laps|openf1:race/.test(key)), []);
});

test('background work never loads full race telemetry between races', async () => {
  world.schedule(-10 * 24, 10 * 24);
  world.finish('1');
  world.setStandings('1', 25, 18);
  world.addFinishedSeason(String(Number(world.season) - 1));
  const keys = recordCacheKeys();
  try {
    // The first run renews the core data, the others the profiles and the pages of the site
    for (let run = 0; run < 10; run++) await nextRun();
    await quiet();
  } finally {
    keys.restore();
  }
  assert.ok((await loadState()).warming?.isComplete);
  assert.ok(keys.reads.includes('f1:swr:races:next'), 'light keys are still renewed');
  assert.deepEqual(keys.reads.filter((key) => /openf1:(race|session_data)|laps|pitstops/.test(key)), []);
});

test('stale copies are renewed inside the budget too', async () => {
  await betweenRaces();
  buildOpenedPages();
  await quiet();
  const before = backgroundRequestCount();
  let sent = 0;
  for (let run = 0; run < 8 && !(await loadState()).warming?.isComplete; run++) {
    await nextRun(2 * HOUR);
    await quiet();
    sent += world.requests.length;
  }
  assert.ok((await loadState()).warming?.isComplete);
  assert.ok(sent > 0);
  assert.equal(sent, backgroundRequestCount() - before);
});

test('lists that expire while pages are opened are loaded again before the next profile', async () => {
  await betweenRaces();
  const paths = await pathsOf();
  await warmAll();
  await quiet();
  // The profiles are still in the cache, the standings behind the list of current ones are kept for 5 minutes
  await saveState({ ...(await loadState()), warming: { version: 'v2', next: paths.indexOf('/drivers/norris') } });
  world.version = 'v2';
  const uncovered = buildOpenedPages();
  const build = world.onOpen;
  world.onOpen = async (path) => {
    await build(path);
    await new Promise((resolve) => setTimeout(resolve, 6 * MINUTE));
  };
  await nextRun();
  assert.equal(world.opened.length, 2);
  assert.deepEqual(uncovered, []);
});

test('on a race weekend the short-lived standings outlast the loading of a slow profile', async () => {
  await betweenRaces();
  const paths = await pathsOf();
  world.schedule(-10 * 24, 24);
  await dropCache();
  await saveState({ ...(await loadState()), warming: { version: 'v1', next: paths.indexOf('/drivers/norris') } });
  const stubbed = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (PROFILE_REQUEST.test(String(input))) await new Promise((resolve) => setTimeout(resolve, 40_000));
    return stubbed(input, init);
  }) as typeof fetch;
  const uncovered = buildOpenedPages();
  await nextRun();
  assert.equal(openedNow()[0], '/drivers/norris');
  assert.deepEqual(uncovered, []);
});

/** Round 2 ended three hours ago and its results are new, so the race weekend goes on and standings live a minute. */
async function newResultsOfAWeekend(): Promise<void> {
  world.schedule(-14 * 24, -3, 10 * 24);
  world.finish('1');
  world.finish('2', 'hamilton');
  world.setStandings('2', 43, 43);
  world.addFinishedSeason(String(Number(world.season) - 1));
}

test('on a race weekend the site finds the standings when the pages of renewed profiles are opened', async () => {
  await newResultsOfAWeekend();
  const uncovered = buildOpenedPages();
  // Only about lists that expire. What happens at the end of the budget is in the tests below.
  world.onMark = () => resetBackgroundBudget();
  let visitorRequests = 0;
  const openedProfiles = new Set<string>();
  for (let run = 0; run < 8 && !(await loadState()).profiles?.isComplete; run++) {
    const before = backgroundRequestCount();
    await nextRun();
    await quiet();
    visitorRequests += world.requests.length - (backgroundRequestCount() - before);
    for (const path of openedNow()) if (/^\/(drivers|constructors)\/./.test(path)) openedProfiles.add(path);
  }
  assert.ok((await loadState()).profiles?.isComplete, output.slice(-5).join('\n'));
  const { drivers, teams } = await currentProfiles();
  assert.equal(openedProfiles.size, drivers.length + teams.length);
  assert.equal(visitorRequests, 0, uncovered.join('\n'));
});

test('at the end of the budget the opened profiles cause few visitor requests', async () => {
  await newResultsOfAWeekend();
  buildOpenedPages();
  const perRun: number[] = [];
  for (let run = 0; run < 8 && !(await loadState()).profiles?.isComplete; run++) {
    const before = backgroundRequestCount();
    await nextRun();
    await quiet();
    perRun.push(world.requests.length - (backgroundRequestCount() - before));
  }
  assert.ok((await loadState()).profiles?.isComplete);
  // Once per run the last batch can meet the end: two lists of standings and two checks of the title
  assert.ok(perRun.every((count) => count <= 4), perRun.join());
});

for (const [name, breakLists] of [
  ['fails', () => void (world.failing = [{ match: /2027\/(driver|constructor)Standings/, status: 400 }])],
  ['is refused because the budget has ended', () => spendAllBut(0)],
  ['never reaches the cache', () => {
    const { set } = cache;
    cache.set = async (key, ...rest) => (/standings/.test(key) ? undefined : set.call(cache, key, ...rest));
  }],
] as [string, () => unknown][]) {
  test(`the pages of profiles are opened and remembered when a list of standings ${name}`, async (t) => {
    await newResultsOfAWeekend();
    const { set } = cache;
    t.after(() => void (cache.set = set));
    let marks = 0;
    let markedAt = 0;
    world.onMark = async ({ scope }) => {
      if (scope !== 'profiles' || marks++ > 0) return;
      markedAt = world.log.length;
      // Gone when the pages are about to be opened
      await cache.flush('f1:standings:*');
      await breakLists();
    };
    await nextRun();
    assert.ok(marks > 0);
    const afterMark = world.log.slice(markedAt);
    const asked = afterMark.slice(0, afterMark.findIndex((line) => line.startsWith('open ')));
    assert.ok(asked.length <= 6, `both lists are asked for three times at most: ${asked.join(', ')}`);
    const { profiles } = await loadState();
    assert.ok(profiles && profiles.done.length >= 3, output.slice(-5).join('\n'));
    assert.ok(openedNow().filter((path) => path.startsWith('/drivers/')).length >= 3);
  });
}

test('a race without results is opened without asking for its highlights', async () => {
  await betweenRaces();
  const keys = recordCacheKeys();
  try {
    await nextRun();
  } finally {
    keys.restore();
  }
  assert.ok(openedNow().includes(`/${world.season}/calendar/2`));
  assert.ok(keys.reads.includes(`f1:openf1:highlights:v1:${world.season}:1`));
  assert.ok(!keys.reads.includes(`f1:openf1:highlights:v1:${world.season}:2`));
});

test('a page whose data cannot be loaded is skipped once, and the others follow', async () => {
  await betweenRaces();
  const last = String(Number(world.season) - 1);
  world.failing = [{ match: new RegExp(`${last}/1/results`), status: 400 }];
  const paths = await pathsOf();
  assert.deepEqual(await warmAll(), paths.filter((path) => path !== `/${last}/calendar/1`));
  world.failing = [];
  await nextRun();
  assert.deepEqual(openedNow(), []);
});

test('a site that fails after naming its version ends the run after three pages, and the rest follows', async () => {
  await betweenRaces();
  const paths = await pathsOf();
  world.failing = [{ match: /site\.test\/(?!api)/, status: 503 }];
  await nextRun();
  assert.deepEqual(openedNow(), paths.slice(0, 3));
  assert.equal((await loadState()).warming?.next, 3);
  world.failing = [];
  assert.deepEqual(await warmAll(), paths.slice(3));
});

test('a page that always answers 500 is opened once and does not hold up the others', async () => {
  await betweenRaces();
  world.failing = [{ match: /site\.test\/2027\/reliability$/, status: 500 }];
  const paths = await pathsOf();
  assert.ok(paths.includes('/2027/reliability'));
  assert.deepEqual(await warmAll(), paths);
});

test('missing profile lists do not hold up the other pages', async () => {
  await betweenRaces();
  mock.timers.tick(2 * HOUR);
  await cache.del(`f1:drivers:${world.season}`);
  world.failing = [{ match: new RegExp(`${world.season}/drivers\\.json`), status: 400 }];
  await nextRun();
  const paths = await pathsOf().catch(() => []);
  assert.deepEqual(paths, [], 'the list is still broken');
  assert.equal(openedNow().at(-1), `/${Number(world.season) - 1}/calendar/1`, output.slice(-8).join('\n'));
  await nextRun();
  assert.deepEqual(openedNow(), []);
  assert.ok(!(await loadState()).warming?.isComplete, 'the profiles are still to come');
  world.failing = [];
  const { drivers, teams } = await currentProfiles();
  assert.deepEqual(await warmAll(), [...drivers.map((id) => `/drivers/${id}`), ...teams.map((id) => `/constructors/${id}`)]);
});

test('several failures in a row end the run, because the source is probably down', async () => {
  await betweenRaces();
  const paths = await pathsOf();
  // Every profile fails
  world.failing = [{ match: PROFILE_REQUEST, status: 400 }];
  await nextRun();
  const pages = paths.filter((path) => !/^\/(drivers|constructors)\//.test(path));
  assert.deepEqual(openedNow(), pages);
  assert.equal((await loadState()).warming?.next, pages.length + 3);
  world.failing = [];
  await nextRun();
  assert.equal(openedNow()[0], paths[pages.length + 3]);
});

// ── Limits ───────────────────────────────────────────────────────────────────

test('warming leaves a part of the budget and the next run continues, also after a restart', async () => {
  await betweenRaces();
  const paths = await pathsOf();
  await nextRun();
  const first = openedNow();
  assert.ok(first.length > 0 && first.length < paths.length, 'more than one hour allows');
  assert.equal(backgroundRequestsLeft(), 80);
  assert.equal((await loadState()).warming?.next, first.length);

  await nextRun(10 * MINUTE, false);
  assert.deepEqual(openedNow(), [], 'the hour is not over');
  assert.ok(!world.log.includes('version'), 'nothing could be opened, so the site is not asked');

  await dropCache();
  await nextRun();
  const second = openedNow();
  assert.equal(second[0], paths[first.length]);
  assert.ok(second.every((path) => !first.includes(path)));
});

test('the renewal of stale copies leaves the reserve alone too, however fast the pages are', async () => {
  // Races ahead have copies that are stale after minutes, and each renewal needs four requests
  world.schedule(...Array.from({ length: 40 }, (_, i) => (i + 2) * 7 * 24));
  await settle();
  await warmAll();
  await quiet();
  world.version = 'v2';
  await nextRun(HOUR);
  await quiet();
  assert.ok(openedNow().length > 40);
  assert.equal(backgroundRequestsLeft(), 80, 'everything up to the reserve was needed');
});

test('a pause in the middle of a page ends the step quietly, and that page comes first in the next run', async () => {
  await betweenRaces();
  const last = String(Number(world.season) - 1);
  world.failing = [{ match: new RegExp(`${last}/1/results`), status: 429 }];
  const paths = await pathsOf();
  await nextRun();
  const index = paths.indexOf(`/${last}/calendar/1`);
  assert.deepEqual(openedNow(), paths.slice(0, index));
  assert.equal((await loadState()).warming?.next, index);
  assert.ok(!output.some((line) => /The run failed|failed:/.test(line)), output.slice(-5).join('\n'));
  world.failing = [];
  await nextRun();
  assert.equal(openedNow()[0], paths[index]);
});

test('no page is opened later than 8 minutes after the run began', async () => {
  await betweenRaces();
  const paths = await pathsOf();
  world.onOpen = () => new Promise((resolve) => setTimeout(resolve, 15_000));
  mock.timers.tick(10 * MINUTE);
  world.clearLog();
  const began = Date.now();
  await runRefresh();
  const { opened } = world;
  assert.ok(opened.length > 10);
  assert.ok(opened.every(({ at }) => at - began < 8 * MINUTE + 30_000));
  assert.ok(Date.now() - began < 9 * MINUTE);
  world.onOpen = () => {};
  await nextRun();
  assert.equal(openedNow()[0], paths[opened.length], 'the next run goes on from there');
});

test('progress is stored during the run, so that a restart repeats little', async () => {
  await betweenRaces();
  let isBehind = false;
  let count = 0;
  world.onOpen = async () => {
    const stored = (await loadState()).warming?.next ?? 0;
    if (count++ - stored > 10) isBehind = true;
  };
  await nextRun();
  assert.ok(count > 20);
  assert.ok(!isBehind);
});

// ── Redis ────────────────────────────────────────────────────────────────────

describe('with Redis', () => {
  let redis: FakeUpstash;
  beforeEach(async () => {
    redis = await FakeUpstash.connect();
    const upstash = globalThis.fetch;
    world.install();
    const upstream = globalThis.fetch;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      String(input).startsWith('https://upstash.test') ? upstash(input, init) : upstream(input, init)) as typeof fetch;
  });
  afterEach(async () => {
    delete process.env['UPSTASH_REDIS_REST_URL'];
    delete process.env['UPSTASH_REDIS_REST_TOKEN'];
    await connectRedis();
  });

  test('after the warming an idle run costs a few commands', async () => {
    await betweenRaces();
    await warmAll();
    await quiet();
    redis.commands.length = 0;
    await nextRun();
    assert.equal(redis.commands.length, 2, redis.commands.join('\n'));
  });

  test('pages are not skipped because Redis is away', async () => {
    await betweenRaces();
    const paths = await pathsOf();
    world.onOpen = () => {
      if (world.opened.length === 5) redis.mode = 'offline';
    };
    await nextRun();
    // What is still in memory needs no command, so the loss is noticed a little later
    const first = openedNow();
    assert.ok(first.length >= 5 && first.length < 20, String(first.length));
    world.onOpen = () => {};
    redis.mode = 'ok';
    const rest = await warmAll();
    const all = new Set([...first, ...rest]);
    assert.deepEqual(paths.filter((path) => !all.has(path)), []);
  });
});

// ── Winter, last because the clock only moves forward ────────────────────────

for (const [name, schedule] of [
  ['with a new calendar', [60 * 24, 67 * 24]],
  ['before the new calendar is published', []],
] as const) {
  test(`in winter (${name}) pages without a season find last season in the cache`, async () => {
    mock.timers.setTime(Date.parse(name.startsWith('with') ? '2028-01-10T12:00:00Z' : '2029-01-10T12:00:00Z'));
    await start();
    world.schedule(...schedule);
    world.addFinishedSeason(String(Number(world.season) - 1));
    world.failing = [{ match: PROFILE_REQUEST, status: 400 }];
    await runRefresh();
    world.failing = [];
    const state = await loadState();
    assert.ok(state.dailyAt);
    await saveState({ ...state, profiles: { standings: state.standings!, done: [], isComplete: true } });
    const uncovered = buildOpenedPages();
    const opened = await warmAll(dropCache);
    assert.deepEqual(uncovered, []);
    assert.ok(opened.includes('/calendar/1'));
    assert.equal(opened.includes(`/${world.season}/calendar/1`), schedule.length > 0);
  });
}
