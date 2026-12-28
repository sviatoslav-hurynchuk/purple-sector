# Static season pages Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve season pages from the Vercel cache under `/2025/standings`-style addresses and refresh them when the backend detects new results.

**Architecture:** Pages move under one `[season]` segment and are built on request (ISR). Addresses without a season are rewritten to `/current/...`. Every 10 minutes cron-job.org calls the backend, which compares Jolpica with the last known state, renews its own cache, tells the frontend which cache tags are outdated and opens the pages.

**Tech Stack:** Next.js 16.2.10 (App Router, no Cache Components), React 19, Express 4, Upstash Redis, `node:test` (backend), Vitest (frontend).

**Spec:** [docs/superpowers/specs/2026-12-27-static-season-pages-design.md](../specs/2026-12-27-static-season-pages-design.md). Read both.

## Delivery

| Part | Tasks | Branch | Result |
|---|---|---|---|
| 0. Proof | 1 | `spike/isr-proof`, never merged | Go or stop |
| 1. Backend | 2 to 8 | `feat/static-season-pages` | Pull request 1, deployed first |
| 2. Frontend | 9 to 15 | `feat/season-paths`, from `main` after part 1 is merged | Pull request 2 |
| 3. Release | 16 | small follow-up branch | Live |

Two pull requests, because a merge to `main` deploys both services and the spec needs the backend first. Every push needs the owner's approval.

## Global Constraints

- Follow WORKFLOW.md: test first, Conventional Commits, no AI attribution lines, `/code-review high` before each push (caching and security). Task commits are combined into a few meaningful ones before the first push.
- Comments and documentation in English.
- `next build` must pass without a backend.
- Jolpica: 4 requests per second, 500 per hour. Background work: at most **200 per hour**.
- Lifetimes: current and next season, pages without a season, current profiles **86400 s**; other pages **2592000 s**; 404 pages at most **86400 s**; missing extra data **300 s**.
- Header for the secret: `x-refresh-secret`. Variable: `REFRESH_SECRET`. Unset means every request is refused.
- Never use `revalidateTag(tag, { expire: 0 })`. Always `revalidateTag(tag, 'max')`.
- `REFRESH_SECRET` and `ADMIN_CACHE_KEY` never appear in URLs or logs.
- **An incomplete answer must not reach the frontend with status 200.** Next.js stores every 200 answer for the lifetime of the request, also when the render then throws, so the page would keep failing or keep the gap for up to 30 days. The frontend asks with `?strict=1` and the backend answers 503 when the data is incomplete (Tasks 2, 4, 10). Without `strict` the answers stay as they are now, for the present frontend.
- For the same reason a shorter page lifetime does not refresh data that was fetched with a longer one. The lifetime of a request is chosen before it is sent.
- **A `notFound()` below a `loading.tsx` answers 200, not 404.** Addresses are checked in a `layout.tsx`, above every `loading.tsx` (Task 12).
- **`usePathname()` and `useSearchParams()` may return `null` for TypeScript.** Next.js switches to these types as soon as `pages/` exists next to `app/`, and `pages/500.tsx` needs that folder. Write `usePathname() ?? ''` and `useSearchParams()?.get(...)`, in new components too, or `next build` fails the type check.
- `/live`, the session watcher and the live engine do not change. No visual changes.
- Tests: fixed clock, no real external calls, `UPSTASH_*` empty.

## Review Focus

Each line is pinned by a test in the task named.

1. A sprint and a qualifying on the same day, with the sprint results published after qualifying ends: both are still refreshed (Task 5).
2. A race moved to another date or cancelled after the schedule was cached: no endless checks, and the new date is used after the daily run (Task 5).
3. Old links with odd values, such as `?season=abc`, `?season=2025&season=2024`, `?round=99`: no 500 and no redirect loop (Task 9).
4. A Render restart in the middle of the profiles stage: the next run continues and does not start again (Task 6).
5. A stored page opened hours after a race started: the calendar shows that race as finished without a hydration warning (Task 13).

---

## Part 0. Proof

### Task 1: Prove the caching mechanism on Vercel

Throwaway code. Nothing here is merged. **Stop and return to the spec if any of checks 1 to 3, 5, 6 or 8 fails.** Checks 4, 7 and 9 only choose between options. Checks 1, 2, 3, 5, 6 and 8 already passed with `next start` on a developer machine; the question here is whether Vercel behaves the same.

**Files (all on `spike/isr-proof`):**
- Create: `packages/frontend/app/api/proof-source/route.ts`, `packages/frontend/app/api/proof-refresh/route.ts`, `packages/frontend/app/proof/[id]/layout.tsx`, `packages/frontend/app/proof/[id]/page.tsx`, `packages/frontend/app/proof/[id]/loading.tsx`, `packages/frontend/app/proof/[id]/error.tsx`
- Create: `packages/frontend/pages/500.tsx`, a static page with a "Try again" link to the same address
- Modify: `packages/frontend/next.config.ts` (rewrite `/proof-alias` to `/proof/current`), `packages/frontend/components/f1/navbar.tsx` and `packages/frontend/components/f1/sections/constructor-back-link.tsx` (null handling, see Global Constraints)

- [ ] **Step 1: Build the proof page.**
  - The source is `force-dynamic` and has no state. With `?mode=flip` it answers 500 while `Math.floor(Date.now() / 120000) % 2 === 1`, otherwise `{ "at": <ISO time> }`. With `?mode=down` it always answers 500, with `?mode=missing` always 404.
  - The page has `revalidate = 2592000`, `generateStaticParams` returning `[]`, and fetches the source with `next: { revalidate: 86400, tags: ['proof'] }`. The mode comes from the id: `flip-*`, `down-*`, `missing-*`, anything else always works. It throws on 500. The layout makes the same request and calls `notFound()` on 404. The page prints `at` from the source and `builtAt`, the time of the render.
  - `proof-refresh` calls `revalidateTag('proof', 'max')` and returns `process.env.VERCEL_DEPLOYMENT_ID ?? null`.
- [ ] **Step 2: Test the lifetime helper.** For `missing-*` and for a page id `short-*`, call before rendering:

```ts
import { unstable_cache } from 'next/cache';
/** Lowers the lifetime of the page being built. Next.js takes the lowest value found on a page. */
export async function limitPageLifetime(seconds: 300 | 86400): Promise<void> {
  await unstable_cache(async () => true, [`page-lifetime-${seconds}`], { revalidate: seconds })();
}
```

- [ ] **Step 3: Run it locally.** `pnpm --filter frontend build` without a backend, then `start`. Expected: the build passes, and `.next/prerender-manifest.json` or the `Cache-Control` / `x-nextjs-cache` headers show 300 for `short-*` and at most 86400 for `missing-*`.
- [ ] **Step 4: Ask the owner to allow the push** of `spike/isr-proof` and to make sure the preview can be opened without a Vercel login, or to provide a bypass token.
- [ ] **Step 5: Check on the preview** with `curl -s -D -` and write down the headers and the `at` value for each:

| # | Check | Passes when |
|---|---|---|
| 1 | Open `flip-1` in a good window, refresh the tag in a bad window, open it 3 times | Every answer is 200 with the old `at`. In the next good window, at least 30 s after the last failure, two visits give a new `at` (Next.js waits 30 s before it tries again) |
| 2 | Open `ok-1`, refresh the tag, open it, wait 5 s, open it again | The second answer has a new `at` after **one** refresh |
| 3 | `/proof-alias` twice | 200, second answer `X-Vercel-Cache: HIT` |
| 4 | Deploy again without changes, open `ok-1` | Record `HIT` or `MISS`. Task 7 is built in both cases, because nothing else opens the previous season in advance |
| 5 | Open `down-1`, never built before | An HTML page with "Try again" from `pages/500.tsx`, not the plain text `Internal Server Error`. When a first build throws, Next.js uses neither `error.tsx` nor `global-error.tsx` (checked with 16.2.10) |
| 6 | `short-1` twice, again after 6 minutes, and once more | `HIT`, then `STALE`, then a new `builtAt`. `at` stays, because the request itself is stored for a day |
| 7 | Throw inside a `<Suspense>` child instead of the page, repeat check 1 | Record whether the old page survives. If not, main data must be awaited outside `<Suspense>` (the plan already assumes this) |
| 8 | `missing-1` twice | Status **404** both times, second answer `X-Vercel-Cache: HIT` |
| 9 | The answer of `proof-refresh` | Record whether the deployment id is there at run time. If not, Task 11 takes the version from a value written during `next build` |

- [ ] **Step 6: Report the table to the owner,** add it to section 10 of the spec on `feat/static-season-pages`, commit `docs: record the results of the caching proof`. Ask before deleting the remote spike branch.

---

## Part 1. Backend

Run backend tests with `pnpm --filter backend test`. One file: `cd packages/backend && npx tsc -p tsconfig.test.json && node --test dist/test-build/test/<name>.test.js`.

### Task 2: Honest answers from profiles

**Files:**
- Modify: `packages/backend/src/services/jolpica/drivers.ts:139-155,210-243`, `packages/backend/src/services/jolpica/constructors.ts:908-1040`, `packages/backend/src/types/f1.ts` (`ConstructorProfile`), `packages/backend/src/routes/{drivers,constructors,standings}.ts`
- Create: `packages/backend/src/services/jolpica/current.ts`
- Test: `packages/backend/test/partial-data.test.ts`, `packages/backend/test/strict-answers.test.ts`

**Interfaces:**
- Produces: `ConstructorProfile.isIncomplete?: boolean`, with the same meaning as on `DriverProfile`; `isStrict(req: Request): boolean` in `utils/http.ts`, true for `?strict=1`;

```ts
// current.ts. Spec, section 6: the season's driver and team lists, its standings, and the code registry:
// all of DRIVER_2026_REGISTRY, but only the teams of CONSTRUCTOR_REGISTRY with an entry in currentDrivers
// (most of that registry is historical).
export function currentProfiles(): Promise<{ drivers: string[]; teams: string[] }>;
```

  and `GET /api/drivers/:driverId/current`, `GET /api/constructors/:constructorId/current` → `{ isCurrent: boolean }`. Both lists hold translated ids.

- [ ] **Step 1: Write failing tests** with `stubFetch` and `recordCacheKeys` in the style of the file:
  - `'a season without standings does not make a driver profile incomplete'`: Jolpica lists 2024, 2025, 2026 for `antonelli`; 2024 answers with an empty `StandingsLists`. Wrap `cache.set` to record the ttl for `f1:driver:profile:v4:antonelli`; assert ttl `> 60` and `isIncomplete === false`.
  - `'a failed season keeps the profile incomplete for one minute'`: 2024 answers 500; assert `isIncomplete === true`, ttl `=== 60`.
  - `'a known team with a failed request is marked incomplete and kept for one minute'`: `/constructors/ferrari/results/1` answers 500; assert `isIncomplete === true` and a write to `f1:constructor:profile:ferrari` with ttl `60`.
  - `'an unknown team with a failed request is an error, not a missing team'`: `/constructors/coloni.json` answers 500; `assert.rejects(getConstructorProfile('coloni'))` and no write to its key.
  - `'a team Jolpica does not know is still not found'`: an empty `Constructors` list; result `null`.
  - `'strict answers refuse incomplete data'`: with `?strict=1` an incomplete driver profile, an incomplete team profile, and latest standings whose title check failed give 503 with `Cache-Control: no-store`. The same three without `strict` give 200. Standings after a round, and empty standings, give 200 with `strict`.
  - `'an incomplete team profile is cached by browsers for one minute'`: `max-age` is 60, as on the drivers route.
  - `'current profiles'`: a driver who is only in the season's driver list, one only in the standings, and one only in `DRIVER_2026_REGISTRY` are current; `michael_schumacher` is not. `cadillac` is current, `brabham` is not. `redbullracing` is current, because the id is first translated with the alias map of `getConstructorProfile` (export it as `normalizeConstructorId`). `verstappen` is current too, through the alias map of `getDriverProfile` (export it as `normalizeDriverId`). If a list request fails, the two addresses answer 500, not `false`.
- [ ] **Step 2: Run them.** Expected: the Antonelli test fails with ttl 60; the team tests fail on `isIncomplete` and on the missing rejection. The other two may pass already; they guard the opposite case.
- [ ] **Step 3: Implement.** In `drivers.ts` remove the `expectedSeasonsCount` lifetime rule, and store a finished season answered without a standing for `CACHE_TTL.ONE_DAY` instead of 60 s. In `constructors.ts` replace the seven Jolpica `.catch(() => null)` with a handler that sets `isIncomplete` for a registry team and rethrows for any other. The formula1.com request stays optional. `currentProfiles` uses `getCurrentSeason()`; an empty list in January is normal and the registry covers it.
- [ ] **Step 4: Run all backend tests.** Expected: pass.
- [ ] **Step 5: Commit** `fix(backend): tell failed requests from missing data`

### Task 3: Background context with fresh reads and a budget

**Files:**
- Create: `packages/backend/src/services/background.ts`
- Modify: `packages/backend/src/services/cache.ts` (`cache.get`, `swr`), `packages/backend/src/services/jolpica/client.ts` (`jolpicaFetch`, the queue, `cachedFetch`), `packages/backend/src/services/openf1.ts` (its own `cachedFetch` and the in-flight map of `getRaceSessionData`), `packages/backend/src/services/jolpica/drivers.ts`, `constructors.ts`, `packages/backend/src/services/f1-official.ts` (keeps its stored numbers when a fresh request fails)
- Test: `packages/backend/test/background.test.ts`

**Interfaces:**
- Produces:

```ts
export const BACKGROUND_REQUESTS_PER_HOUR = 200;
export class BackgroundPausedError extends Error {}
/** Runs work under the background budget. With fresh, cached values older than the start of the call are not used. */
export function runInBackground<T>(work: () => Promise<T>, options?: { fresh?: boolean }): Promise<T>;
export function freshSince(): number | undefined;
export function isBackground(): boolean;
/** Counts one request sent to Jolpica. Throws BackgroundPausedError when the budget is used up or background work is paused. */
export function spendBackgroundRequest(): void;
/** Stops background work for 5 minutes, or longer if Jolpica asks for it. */
export function pauseBackground(seconds?: number): void;
export function resetBackgroundBudget(): void; // tests
```

- [ ] **Step 1: Write failing tests:**
  - `'a fresh read replaces the cached value and its route copy'`: fill `getRaceSchedule('2026')` and `cache.swr('f1:swr:races:schedule:2026', ...)`, change the stubbed answer, call both inside `runInBackground(..., { fresh: true })`; a normal read afterwards returns the new value.
  - `'a failed fresh read keeps the old value'`: Jolpica answers 500; the call rejects and a normal read still returns the old value.
  - `'a fresh read ignores a "not available" marker'`: `getRacePitStops` first finds nothing, then data; the fresh read returns the data.
  - `'finished seasons are not requested again'`: a value stored with ttl `CACHE_TTL.THIRTY_DAYS` is used inside a fresh context.
  - `'an incomplete profile does not replace a complete one'`: fresh `getDriverProfile` with one failed request rejects; the old profile stays.
  - `'background work stops at 200 requests an hour, visitors do not'`: with mocked time, request 201 inside the context rejects with `BackgroundPausedError`, the same request outside succeeds, and after 60 minutes the context works again.
  - `'every attempt counts, not every call'`: Jolpica always answers 500; background calls continue until they are refused. The number of `fetch` calls is exactly 200.
  - `'background work stops on any 429'`: after one 429 without `Retry-After` the background request rejects with `BackgroundPausedError` and is not repeated, and the next one does not call `fetch`. After 5 minutes it works again. A visitor's request that gets a 429 also pauses background work, but is itself repeated as today.
  - `'a failed formula1.com request keeps the earlier official numbers'`: a fresh profile read uses the stored official stats when the new request returns nothing.
  - `'a visitor request sent from a queue started by background work is not counted'`, and the opposite.
  - `'a fresh OpenF1 read does not join an older request'`.
  - `'a visitor does not fail with a paused background request'`: a visitor asks for the same key while a background request for it is waiting; the background request is refused with `BackgroundPausedError`, the visitor still gets the data. For `cachedFetch` and for `swr`.
  - `'a fresh read does not take the old value while another request holds the lock'`: `swr` waits for a lock and then reads the cache; in a fresh context an entry older than the start does not count there either.
- [ ] **Step 2: Run.** Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Use `AsyncLocalStorage` so that nested calls are covered without new parameters. A cached entry counts as missing when `entry.cachedAt < freshSince()` and `entry.ttl < CACHE_TTL.THIRTY_DAYS`. Values are replaced only after a successful fetch, never deleted first. Inside a fresh context both `cachedFetch` functions, `swr`, `getRaceSessionData` and the two profile functions must not join a request that started outside it. The other way round, a visitor must never join a request started by background work, because that one can be refused: keep the two apart, for example with separate in-flight keys. The queue runs items from timers started by other callers, so the async context is not reliable there: `jolpicaFetch` reads `isBackground()` when it is called and stores it on the queue item. The queue calls `spendBackgroundRequest()` before **each attempt** of such an item, in a sliding window of one hour.
- [ ] **Step 4: Run all backend tests.** Expected: pass.
- [ ] **Step 5: Commit** `feat(backend): add a background context with fresh reads and a request budget`

### Task 4: Small answer for race radio

**Files:**
- Modify: `packages/backend/src/routes/openf1.ts`, `packages/backend/src/services/openf1.ts`
- Test: `packages/backend/test/race-highlights-route.test.ts`

**Interfaces:**
- Produces: `GET /api/openf1/race/:season/:round/highlights` returning `{ season, round, highlights: RaceHighlight[] }`, or 503 while the race data is incomplete; `getRaceHighlights(season, round): Promise<{ highlights: RaceHighlight[]; isComplete: boolean } | null>`, stored under `f1:openf1:highlights:v1:${season}:${round}`. `GET /api/openf1/race/:season/:round?strict=1` answers 503 when `isComplete` is false, and for a race up to 7 days ago also when its laps are missing or OpenF1 does not list it yet. When only the radio is missing it answers 200, because some races have little radio. `buildDriverMap` keeps its signature and stays for the live side only.

Radio and laps can appear after the results. Missing ones are therefore final only when the race started more than 7 days ago. Without laps every message would say "Lap 1", and clips from before the race would not be filtered out.

| Highlights | Race started | `isComplete` | Stored for |
|---|---|---|---|
| Not empty, results known | more than 7 days ago | true | 30 days |
| Not empty, results and laps known | up to 7 days ago | true | 1 day |
| Not empty, results known, no laps | up to 7 days ago | false | 5 minutes |
| Empty, results known | more than 7 days ago | true | 1 day |
| Empty, results known | up to 7 days ago | false | 5 minutes |
| Any, no results | any | false | not stored |
| Race not listed by OpenF1 | up to 7 days ago or not yet | false | not stored |

An older race that OpenF1 does not list, and an unknown round, give `null` (404).

- [ ] **Step 1: Write failing tests:**
  - Each row of the table, with a fixed clock, checking the ttl passed to `cache.set`.
  - `'opened before the race, then the results and radio arrive'`: call the highlights and `getRaceSessionData` before the race with empty OpenF1 lists; then results and one radio message appear and 6 minutes pass; both calls return the message.
  - The second call for a complete race reads only the `highlights` key. No call writes a `session_data`, `laps` or `team_radio` key.
  - A failed `/drivers` request, a 404 and an empty list store neither highlights nor a driver map. One load sends one `/drivers` request.
  - `buildDriverMap` still returns the fallback numbers when `/drivers` fails (guards the live side, passes before the change). Race data loaded after such a failure does not use the map it stored.
  - A race that OpenF1 does not list is not replaced by another one: the first of the season, one in the same country, at the same circuit, in the same week elsewhere, or its cancelled session.
  - An incomplete race gives 503 with `no-store`; a season before 2023 gives 404; an OpenF1 answer of 500 for `/sessions` gives 500, **not** 404; a failed Jolpica schedule during session lookup gives 500 and stores no session mapping.
  - The full address with `strict=1` gives 503 for an incomplete race, and 200 without it. For a recent race without laps the same; without radio only, 200 in both cases. Both kinds are cached by browsers for 5 minutes, and late data is shown after that time.
  - Race data stored under the old keys is not served.
- [ ] **Step 2: Run.** Expected: FAIL with 404 for the new route.
- [ ] **Step 3: Implement.** `getRaceHighlights` requests drivers, race control, laps, pit stops and radio with `openF1Fetch` directly, maps them as `getRaceSessionData` does (extract the shared part) and stores only the result, because the laps of one race are megabytes. Any failed part makes the call fail, also the driver list. An empty driver list counts as failed, because `openF1Fetch` turns a 404 into an empty list. The live side must not change: `session-watcher.ts` and `live-polling.ts` call `buildDriverMap` too and rely on the fallback numbers. So keep it for them, and do not use it for race data: the map it stores may hold fallback numbers for a day. `getRaceHighlights` and `getRaceSessionData` build the map from the driver list they have loaded. `getRaceSessionData` counts a failed list like its other failed parts; for an unfinished race it then goes on with the fallback numbers, which are not stored. In the `cachedFetch` of `openf1.ts` store an empty list for `TTL.NEGATIVE_CACHE` instead of a day, and store `session_data` for the same short time when its laps or radio are empty and the race started up to 7 days ago. During that time the route stores no copy of its own. In `resolveSessionKey` never guess, because another race's data would be stored for a long time: remove `.catch(() => [])` from the schedule request, ignore cancelled sessions, accept a match by date, circuit, locality or country only within 3 days of the scheduled date, and drop the match by round index. Use new versions of the keys that can hold a guessed race: `session_map:v3`, `session_data:v15`, `f1:swr:openf1:race:v2`.
- [ ] **Step 4: Run all backend tests.** Expected: pass.
- [ ] **Step 5: Commit** `feat(backend): serve race radio highlights without the full telemetry`

### Task 5: Decide when to check and what changed

**Files:**
- Create: `packages/backend/src/services/refresh/sessions.ts`, `packages/backend/src/services/refresh/state.ts`
- Test: `packages/backend/test/refresh-sessions.test.ts`

**Interfaces:**
- Produces:

```ts
export type ResultSession = 'qualifying' | 'sprint' | 'race';
export interface EndedSession { round: string; session: ResultSession; endedAt: number }
export function endedSessions(races: Race[], now: number): EndedSession[]; // ended 0 to 7 days ago, oldest first
export function isDue(endedAt: number, lastCheckedAt: number | undefined, now: number): boolean;

export interface RefreshState {
  standings?: string;                                   // hash
  sessions: Record<string, { hash?: string; checkedAt: number }>; // key `${season}:${round}:${session}`
  details: Record<string, { laps: boolean; pitStops: boolean; openF1: boolean; checkedAt: number }>; // `${season}:${round}`
  profiles?: { standings: string; done: string[] };
  dailyAt?: number;
  warming?: { version: string; next: number };
}
export function loadState(): Promise<RefreshState>;
export function saveState(state: RefreshState): Promise<void>; // key f1:refresh:state:v1, 30 days
export function contentHash(value: unknown): string;
```

- [ ] **Step 1: Write failing tests** with fixed dates:
  - Durations after the start time: qualifying 60 min, sprint 60 min, race 120 min. A race at `2027-03-07T15:00:00Z` is absent at `16:59Z` and present at `17:00Z`.
  - `isDue`: within 12 hours always true; at 13 hours false if checked 23 hours ago, true if 24; after 7 days the session is absent from `endedSessions`.
  - Sprint `2027-03-20T11:00:00Z` and qualifying `15:00Z`: at `16:30Z` both are returned (Review Focus 1).
  - A race without a `time` counts as ended at the end of its day (UTC).
  - A race moved from 7 to 14 March: with the new schedule nothing is returned on 7 March; with an empty schedule nothing is returned (Review Focus 2).
  - Practice and sprint qualifying never appear.
  - `loadState` returns `{ sessions: {}, details: {} }` for an empty cache.
- [ ] **Step 2: Run.** Expected: FAIL, module not found.
- [ ] **Step 3: Implement** as pure functions; only `loadState` and `saveState` touch the cache.
- [ ] **Step 4: Run.** Expected: pass.
- [ ] **Step 5: Commit** `feat(backend): decide which sessions need a results check`

### Task 6: Refresh stages

**Files:**
- Create: `packages/backend/src/services/refresh/site.ts`, `packages/backend/src/services/refresh/stages.ts`, `packages/backend/src/services/refresh/index.ts`
- Test: `packages/backend/test/refresh-stages.test.ts`

**Interfaces:**
- Consumes: Tasks 3 and 5, `currentProfiles` from Task 2, `getRaceHighlights` from Task 4.
- Produces:

```ts
// site.ts. Base address: first item of FRONTEND_URL.
export type RefreshScope =
  | { scope: 'core'; season: string; rounds: string[] }
  | { scope: 'details'; season: string; round: string }
  | { scope: 'profiles'; drivers: string[]; teams: string[] }; // 1 to 3 ids together
export function markOutdated(target: RefreshScope): Promise<void>; // POST /api/refresh, throws unless 2xx
export function siteVersion(): Promise<string>;                    // GET /api/refresh -> { version }
export function openPages(paths: string[]): Promise<void>;         // one at a time; failures are logged, not thrown
export const MARK_DELAY_MS = 5000; // wait between markOutdated and openPages: the mark is not instant (spec, section 10, result 2)
export function corePaths(season: string, rounds: string[]): string[];

// index.ts
export function runRefresh(now?: number): Promise<void>; // a second call while one is running returns at once
```

`corePaths('2027', ['5'])` is, in this order: `/`, `/standings`, `/2027/standings`, `/2027/calendar/5`, `/calendar/5`, `/calendar`, `/2027/calendar`, `/head-to-head`, `/2027/head-to-head`, `/reliability`, `/2027/reliability`, `/constructors`, `/2027/constructors`.

- [ ] **Step 1: Write failing tests.** Stub Jolpica and the site, and record calls in order:
  - No session ended and the daily run is recent: no Jolpica results or standings request, no `markOutdated`.
  - New race results: exactly one core refresh; the same answers on the next run: none; standings changed afterwards: one more.
  - Empty results and unchanged standings: no refresh.
  - Results corrected while both standings stay the same (a changed `positionText` in a session already seen): one core refresh.
  - At most 5 Jolpica requests per detection run with a sprint, a qualifying and pending standings, and at most 5 with a race whose laps and pit stops are pending.
  - Core: when `markOutdated` is called, a normal read of standings (latest and after that round), next race, title status, head-to-head, season reliability, the reliability history of a team and that race (service and route copies) already gives the new data.
  - Core: one failed Jolpica request means no `markOutdated`, old values stay readable, and the next run tries again.
  - No page is opened earlier than `MARK_DELAY_MS` after `markOutdated` (fake timers), in every stage.
  - The site answers 500: the state is unchanged and the next run tries again.
  - A failed OpenF1 or profile request does not prevent the core refresh in the same run.
  - Laps that appear two runs after the results trigger one `details` refresh and open the race, `/laps` and `/pit-stops` pages of that round only. Radio that appears later triggers one more. OpenF1 copies stored before the race are not used.
  - Standings changed: profiles are refreshed after core; when the budget ends after 3 of 10, the next run continues with the fourth, also after a restart (Review Focus 4).
  - Profiles go in batches of at most 3: load, `markOutdated` with exactly these ids, open these pages, save `done`. When `markOutdated` is called, a normal read of each profile in the batch gives the new data. A retired driver's id is never sent.
  - The budget ends inside a batch: nothing of that batch is marked or added to `done`.
  - 24 hours after `dailyAt`: one core refresh without a change, with the schedule and only the latest and the upcoming round. It also reads both standings and stores their hash; if the hash differs from `profiles.standings`, the profiles stage starts. With an empty state in winter this gives one core refresh and one full profiles stage.
  - Every address in `corePaths` finds its data in the backend cache: after the core stage, reading what these pages need sends no Jolpica request. In January this includes last season's data for `/`, `/standings`, `/constructors`, `/head-to-head` and `/reliability`.
  - After the last race of the season `/api/races/next` answers 404, not the finished race.
- [ ] **Step 2: Run.** Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Order: detection, core, details, profiles, warming (Task 7). Detection asks Jolpica directly with `jolpicaFetch` inside `runInBackground`: both standings, then one request for **each due session, also one seen before**, because results can be corrected; sessions without a stored hash first, then the newest. What is left of the 5 requests goes to details (`laps?limit=1`, `pitstops?limit=1`); the rest waits for the next run. The details stage loads with `{ fresh: true }`, including OpenF1. Core loads with `{ fresh: true }` through the same functions the routes use, and also the standings after each round in `rounds` and the season's driver and team lists. Addresses without a season may show last season; load its data without `fresh`, because it is finished. After the season reliability is renewed, delete the `f1:reliability:history:v3:{team}:{season}` keys of that season's teams: they are built from data already in the cache, while loading them fresh would request four finished seasons again. To avoid copies of cache options, export the loader of each `swr` route (as `standingsCacheOptions` already is) and use it in both places. Save the state after each stage. `BackgroundPausedError` ends the run quietly.
- [ ] **Step 4: Run all backend tests.** Expected: pass.
- [ ] **Step 5: Commit** `feat(backend): refresh the site in stages after new results`

### Task 7: Warming after a frontend deploy

Needed whatever Task 1, check 4 shows: nothing else opens the previous season in advance (spec, section 6). For pages that survived a deploy it costs little.

**Files:**
- Create: `packages/backend/src/services/refresh/warming.ts`
- Modify: `packages/backend/src/services/refresh/index.ts`
- Test: `packages/backend/test/refresh-warming.test.ts`

**Interfaces:**
- Consumes: `siteVersion`, `openPages`, `runInBackground`, `RefreshState.warming`.
- Produces: `warmStep(state: RefreshState, now: number): Promise<RefreshState>`, `warmingPaths(currentSeason: string, currentRounds: string[], previousRounds: string[], profiles: string[]): string[]`.

- [ ] **Step 1: Write failing tests:**
  - `warmingPaths` order: list pages of the current season (both address forms), list pages of the previous season, races of the current season, races of the previous season, profiles. No path ends in `/laps` or `/pit-stops`.
  - The same version twice: nothing is opened. A new version: warming starts once and continues from `next` in later runs.
  - The data of a page is loaded inside the budget before the page is opened. For a race page that is the race and `getRaceHighlights`; no `session_data` or `laps` key is written.
  - No warming in a run that refreshed core data.
  - The site does not answer the version request: no warming, no error.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Stop starting new pages 8 minutes after the run began, so that runs do not overlap.
- [ ] **Step 4: Run.** Expected: pass.
- [ ] **Step 5: Commit** `feat(backend): open the main pages after a frontend deploy`

### Task 8: Protected address, lighter start, pull request 1

**Files:**
- Create: `packages/backend/src/routes/refresh.ts`, `packages/backend/src/utils/secret.ts`
- Modify: `packages/backend/src/index.ts`, `packages/backend/src/services/jolpica/warming.ts`, `packages/backend/.env.example`, `README.md`
- Delete: `packages/backend/src/services/cache-refresher.ts`
- Test: `packages/backend/test/refresh-route.test.ts`, `packages/backend/test/redis-usage.test.ts`, `packages/backend/test/redis-cache.test.ts`

**Interfaces:**
- Produces: `POST /api/admin/refresh` with header `x-refresh-secret`; `isValidSecret(given: unknown, expected: string | undefined): boolean`.

- [ ] **Step 1: Write failing tests:** a right secret gives 202 before the refresh has finished; a wrong, missing, empty or longer secret gives 401 and starts nothing; an unset `REFRESH_SECRET` gives 401 even for an empty header; `ADMIN_CACHE_KEY` is not accepted; `warmCache()` requests the next race, the schedule and both standings, and no `/drivers/{id}`, `/constructors/{id}`, `/laps` or `/pitstops`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Compare SHA-256 digests with `crypto.timingSafeEqual`. Mount the router before `adminRouter`. Remove the refresher and its start and stop calls. Tests that covered it: keep the rule "background work never loads full race telemetry" by pointing it at `runRefresh` between races, replace the refresher's daily command count with the count for 144 idle runs of `runRefresh`, and name the changed requirement in the commit.
- [ ] **Step 4: Correct the site address** `purple-sector-sviatoslav.vercel.app` to `purple-sector-54.vercel.app` in `index.ts`, `.env.example` and `README.md`. Add `REFRESH_SECRET` and the new routes to the README.
- [ ] **Step 5: Run all checks** from WORKFLOW.md section 5. Start the backend with empty `UPSTASH_*`, call the address with and without the secret, and check that the current live site still works against this branch's answers (`/api/constructors/ferrari`, `/api/standings/drivers`).
- [ ] **Step 6: Commit** `feat(backend): replace the constant refresher with a protected refresh call`. Run `/code-review high`, answer each finding, combine commits, ask the owner to approve the push.
- [ ] **Step 7: After the merge and deploy,** check `/api/health`, a refused call without the secret, and the Render log for repeated 429 pauses. The refresh is still idle, because the cron job does not exist yet.

---

## Part 2. Frontend

Run tests with `pnpm --filter frontend test`.

### Task 9: Addresses

**Files:**
- Create: `packages/frontend/lib/routes.ts`, `packages/frontend/proxy.ts`
- Modify: `packages/frontend/next.config.ts`
- Test: `packages/frontend/test/routes.test.ts`

**Interfaces:**
- Produces:

```ts
export type SeasonParam = number | 'current';
export const REDIRECT_STATUS: 307 | 308 = 307;       // 308 in Task 16
export const CALENDAR_LINKS_USE_NEW_FORM = false;    // true in Task 16
export function parseSeasonParam(value: string): SeasonParam | null; // 1950..getMaxYear(), digits only, or 'current'
export function legacyRedirect(url: URL): string | null;             // path and query of the new address
export function seasonPath(season: number | string | undefined, page: SeasonPage, ...rest: (string | number)[]): string;
export type SeasonPage = 'standings' | 'calendar' | 'constructors' | 'head-to-head' | 'reliability';
export function stripSeason(pathname: string): string;               // '/2025/standings' and '/current/standings' -> '/standings'
```

- [ ] **Step 1: Write failing tests** as a table for `legacyRedirect`:

| Old | New |
|---|---|
| `/standings?season=2025` | `/2025/standings` |
| `/standings?season=2025&round=5` | `/2025/standings/5` |
| `/standings?round=5` | `/standings/5` |
| `/calendar?season=2025` | `/2025/calendar` |
| `/calendar/5?season=2025` | `/2025/calendar/5` |
| `/calendar/5/laps?season=2025&lap=12` | `/2025/calendar/5/laps?lap=12` |
| `/calendar/5/pit-stops?season=2025` | `/2025/calendar/5/pit-stops` |
| `/constructors?season=2025` | `/2025/constructors` |
| `/drivers`, `/drivers?season=2025` | `/constructors`, `/2025/constructors` |
| `/head-to-head?season=2025&team=ferrari` | `/2025/head-to-head?team=ferrari` |
| `/reliability?season=2025&team=ferrari&from=profile` | `/2025/reliability/ferrari?from=profile` |
| `/reliability?team=ferrari` | `/reliability/ferrari` |
| `/constructors/ferrari?from=reliability&season=2025` | none |
| `/standings`, `/head-to-head?team=ferrari`, `/calendar/5/laps?lap=3` | none |
| `/standings?season=abc` | `/standings` |
| `/standings?season=2025&season=2024` | `/2025/standings` |
| `/standings?season=1900` | `/1900/standings` (which gives 404) |
| `/standings?season=2025&round=99` | `/2025/standings/99` (which gives 404) |
| `/reliability?team=../../x` | `/reliability` |

  Also: `legacyRedirect` of every new address is `null` (no loops, Review Focus 3); `parseSeasonParam` gives `null` for `1949`, `02025`, `2025x`, and at `2027-09-30` for `2028`, but `2028` at `2027-10-01`; `seasonPath(undefined, 'standings')` is `/standings`.
- [ ] **Step 2: Run.** Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** `proxy.ts` only calls `legacyRedirect`. Its `matcher` uses `has: [{ type: 'query', key: ... }]` for `season`, `round` and `team`, plus `/drivers`, so that ordinary page views do not run it. In `next.config.ts` add rewrites from `/` and from each page without a season, including `/standings/:round`, `/calendar/:round`, its two subpages and `/reliability/:team`, to `/current/...`.
- [ ] **Step 4: Run.** Expected: pass.
- [ ] **Step 5: Commit** `feat(frontend): define season addresses and redirects from the old ones`

### Task 10: Data access that keeps failures apart

**Files:**
- Create: `packages/frontend/lib/page-cache.ts`
- Modify: `packages/frontend/lib/api.ts`, `packages/frontend/lib/season.ts`, `packages/frontend/types/f1.ts`
- Test: `packages/frontend/test/api.test.ts`, `packages/frontend/test/season.test.ts`, `packages/frontend/test/page-cache.test.ts`

**Interfaces:**
- Produces:

```ts
// page-cache.ts
export const ONE_DAY = 86400; export const THIRTY_DAYS = 2592000; export const FIVE_MINUTES = 300;
export function seasonLifetime(season: number): number; // ONE_DAY for the current and later years, else THIRTY_DAYS
export const tags = {
  current: 'current', driver: (id) => `profile:driver:${id}`, team: (id) => `profile:team:${id}`,
  core: (season) => `core:${season}`, race: (season, round) => `race:${season}:${round}`,
  details: (season, round) => `details:${season}:${round}`,
};
export function limitPageLifetime(seconds: 300 | 86400): Promise<void>; // as proved in Task 1
export type Extra<T> = { data: T | null; failed: boolean };
export function loadExtra<T>(load: () => Promise<T | null>): Promise<Extra<T>>; // on failure limits the page to 300 s

// api.ts, new
export function getRaceHighlights(season: number, round: number): Promise<RaceHighlight[] | null>; // 3.5 s limit, no retries
export function isCurrentProfile(kind: 'driver' | 'team', id: string): Promise<boolean>;
// season.ts
export function resolveSeason(param: SeasonParam, kind: 'results' | 'calendar'): Promise<number>;
```

| Data | Tag |
|---|---|
| Standings, schedule, driver and team lists, head-to-head, reliability | `core:{season}` |
| Race detail | `race:{season}:{round}` |
| Laps, pit stops, OpenF1, highlights | `details:{season}:{round}` |
| Next race, and every request made by `resolveSeason('current')` | `current` in addition |
| Profile, and `isCurrentProfile` | `profile:driver:{id}` or `profile:team:{id}` |

`isCurrentProfile` is stored for 30 days. Its answer decides the lifetime of the profile request: 86400 when current, otherwise 2592000. The refresh marks both when a driver becomes current. Other spellings of an id redirect to the main one (Task 12), so that one page and one tag exist per profile.

- [ ] **Step 1: Write failing tests:**
  - For every function in `api.ts` used by a stored page: 500 and a network error reject, 404 gives `null`, an empty list stays an empty list.
  - `getDriverStandings(2026)` rejects for `{ standings: [x], championship: null }`; it resolves for the same answer with a round, and for an empty list.
  - A profile with `isIncomplete: true` rejects, for drivers and teams.
  - Profiles, latest standings and the full OpenF1 answer are requested with `strict=1`, and 503 rejects.
  - A profile request has `revalidate` 86400 when `isCurrentProfile` is true and 2592000 when it is false.
  - The `next` options passed to `fetch` match the table and `seasonLifetime`, with the clock at 2027-05-01: 2027 and 2028 give 86400, 2026 gives 2592000.
  - `loadExtra`: a failure gives `{ data: null, failed: true }` and limits the page to 300 s; `null` (404) gives `failed: false` and no limit. Highlights that take longer than 3.5 s count as a failure.
  - `resolveSeason('current', ...)` rejects when the backend is down. This replaces the two "during an outage" tests, because the requirement changed (spec, section 5). `resolveSeason` replaces `resolveResultsSeason` and `resolveCalendarSeason`; the other season tests keep their expected values and call the new function. The case with a repeated query (`['2024', '2025']`) moves to the `legacyRedirect` table, which already has it. `app/api/calendar/[season]/route.ts` uses it inside its `try` and answers 503 when the season cannot be found; add a test for that. Its handling of the address stays as today, because calendars are subscribed to it: a non-number means the current season, a year out of range the nearest valid one (`parseYear`).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Remove `apiFetchNullable`. Keep the retries. During development `no-store` stays.
- [ ] **Step 4: Run.** Expected: pass.
- [ ] **Step 5: Commit** `feat(frontend): separate failed requests from missing data`

### Task 11: Protected refresh route

**Files:**
- Create: `packages/frontend/app/api/refresh/route.ts`, `packages/frontend/lib/refresh.ts`
- Modify: `packages/frontend/.env.example`
- Test: `packages/frontend/test/refresh.test.ts`

**Interfaces:**
- Consumes: `tags`; the `RefreshScope` body from Task 6.
- Produces: `POST /api/refresh` → `{ refreshed: string[] }`, `GET /api/refresh` → `{ version: string }`, `tagsForScope(body: unknown): string[] | null`.

- [ ] **Step 1: Write failing tests** with `next/cache` mocked:
  - `{ scope: 'core', season: '2027', rounds: ['5'] }` → `['core:2027', 'current', 'race:2027:5']`.
  - `{ scope: 'details', season: '2027', round: '5' }` → `['details:2027:5', 'race:2027:5']`; `{ scope: 'profiles', drivers: ['norris'], teams: ['mclaren'] }` → `['profile:driver:norris', 'profile:team:mclaren']`.
  - An unknown scope, season `1900`, round `51`, more than 3 rounds, no profile id or more than 3 together, an id that does not match `/^[a-z0-9_-]{1,64}$/`, or invalid JSON → 400 and no call.
  - A wrong or missing secret, or an unset variable → 401 for both methods.
  - Every call is `revalidateTag(tag, 'max')`.
  - `version` is `VERCEL_DEPLOYMENT_ID`, or `local` when unset (see Task 1, check 9).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Same digest comparison as in Task 8. Mark the route `force-dynamic`.
- [ ] **Step 4: Run.** Expected: pass.
- [ ] **Step 5: Commit** `feat(frontend): add a protected route that marks pages as outdated`

### Task 12: Move the pages

**Files:**
- Move under `packages/frontend/app/(main)/[season]/`: `page.tsx` (home), `standings/`, `calendar/` with `[round]/`, `laps/`, `pit-stops/`, `constructors/page.tsx` and its `loading.tsx`, `head-to-head/`, `reliability/`
- Create: `packages/frontend/pages/500.tsx`, `packages/frontend/lib/page-params.ts`, `[season]/standings/[round]/page.tsx`, `[season]/reliability/[team]/page.tsx`, `app/(main)/not-found.tsx`, and the layouts below
- Move: `calendar/[round]/not-found.tsx` to `[season]/calendar/not-found.tsx`, because a layout's `notFound()` is shown by the segment above it
- Delete: `packages/frontend/app/(main)/drivers/page.tsx`
- Stay: `live/`, `drivers/[driverId]/`, `constructors/[constructorId]/`
- Modify: the section components that take `searchParams` (`standings-content`, `race-detail-content`, `calendar-race-list`, `constructors-content`, `next-race-section`, `dashboard-standings`, `season-recap-section`, `constructor-profile-content`), the two profile pages, `packages/frontend/app/layout.tsx` (`metadataBase`), `packages/frontend/components/f1/navbar.tsx` and `packages/frontend/components/f1/sections/constructor-back-link.tsx` (null handling, see Global Constraints)
- Test: `packages/frontend/test/pages.test.ts`

**Interfaces:**
- Consumes: Tasks 9 and 10.
- **Where addresses are checked.** A `loading.tsx` above the check turns a 404 into a 200, so the check is in a layout and each list page with its `loading.tsx` moves into a route group, for example `[season]/standings/(list)/`. The loading screens stay.

| Layout | Calls `notFound()` when |
|---|---|
| `[season]/layout.tsx` | `parseSeasonParam` gives `null` |
| `[season]/(home)/layout.tsx` | the season is not `current` |
| `[season]/standings/[round]/layout.tsx` | the round is not 1 to 50 |
| `[season]/calendar/[round]/layout.tsx` | the round is not 1 to 50, or the race detail is a 404 |
| `[season]/reliability/[team]/layout.tsx` | the backend answers 404 for the team |
| `drivers/[driverId]/layout.tsx`, `constructors/[constructorId]/layout.tsx` | the profile is a 404. If the id in the profile differs from the one in the address, the layout calls `redirect()` to the address with the profile's id. In the page, below `loading.tsx`, it would answer 200 |

  No `loading.tsx` remains in `(main)/` itself or in a folder above one of these layouts. `app/(main)/loading.tsx` moves to `[season]/(home)/`; check that `/live` looks as before without it. The page repeats the same request; Next.js sends it once.
- **The page and its `generateMetadata` make the same check themselves, before any request.** Next.js renders them at the same time as the layout, so a check only in the layout does not stop them: they would call the backend, and answer 500 when it is down. Put the checks into `packages/frontend/lib/page-params.ts`, used in all three places. Each limits the page to 86400 s before it calls `notFound()`:

```ts
export function requireSeason(value: string): Promise<SeasonParam>;
export function requireCurrent(value: string): Promise<'current'>;       // home page only
export function requireRound(value: string): Promise<number>;            // 1 to 50
export function requireFound<T>(data: T | null): Promise<T>;             // null means the backend answered 404
```


- Produces: section components take `season: number` (and `round?: number`, `teamId?: string`) instead of `searchParams`. Each page exports `revalidate = 2592000` and `generateStaticParams` returning `[]`.

- [ ] **Step 1: Write failing tests** that call the layout and page functions with a stubbed `fetch`:
  - Each layout, page and `generateMetadata`, called on its own, with season `1949`, `abc` or `2050`: `notFound` is called, `fetch` is not, and the lifetime is limited to 86400.
  - Rounds `0`, `51` and `x` behave the same way. An unknown round, driver or team (backend 404): `notFound`, 86400.
  - Each page: a 500 for each piece of main data (spec, section 7 table) rejects.
  - Race, laps and pit stops with failed extra data resolve and are limited to 300. With extra data missing (404) there is no limit.
  - Home with `/api/races/next` answering 404 shows the recap; answering 500 rejects.
  - `/2025` (home with a year) calls `notFound` without a request, in the layout and in the page.
  - `/constructors/redbullracing` redirects to `/constructors/red_bull` and `/drivers/verstappen` to `/drivers/max_verstappen`; `/constructors/red_bull` does not redirect.
  - No `loading.tsx` file lies in a folder above a layout from the table (read the file tree).
  - The team profile of a team that is not current does not request standings or the season.
  - `/2025/standings/40`, a round with no standings: the empty state, not the standings of the whole season, and no check on the server whether the race is past.
  - The race page of a race without results does not request highlights.
  - The canonical address of `/standings` in June 2027 is `/2027/standings`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Await main data in the page itself, outside `<Suspense>` (Task 1, check 7). Remove every `.catch(() => [])` and `.catch(() => null)` around main data, and server use of `mock` parameters. The race page uses `getRaceHighlights`, which replaces the present 3.5 s limit with its own, and only when the race has results. The team profile requests standings only for a current team, otherwise their one-day lifetime would apply to every team page. Read `team`, `lap`, `from` in client components with `useSearchParams` inside a small `<Suspense>` whose fallback is the same content without the parameter. The profile pages no longer list ids in `generateStaticParams`; the lifetime follows `isCurrentProfile`.
- [ ] **Step 4: Error page.** Create `packages/frontend/pages/500.tsx`, as proved in Task 1, check 5. It has the look and texts of `app/global-error.tsx`, no data, and a retry that reloads the address. It is the only file in `pages/`; say why in a comment. `error.tsx` and `global-error.tsx` stay for errors in the browser.
- [ ] **Step 5: Run** the tests and `pnpm --filter frontend build` **without a backend**. Expected: pass; the build output lists the season routes as built on request, none as dynamic (`ƒ`) except the API routes. Then `next start` against a stub backend and `curl -o /dev/null -w '%{http_code}'`: **404** for `/1949/standings`, `/foo`, `/foo/standings`, `/2025`, `/2025/calendar/51`, `/2025/calendar/40` and `/drivers/nobody` (both 404 in the stub), 307 for `/constructors/redbullracing`, 200 for `/standings`. The stub receives **no request** for the first five addresses, and they stay 404 while it answers 500. Then, with the stub answering 500, a page never built gives HTML with "Try again" and not plain text; after the stub works again the next visit gives 200.
- [ ] **Step 6: Commit** `feat(frontend): serve season pages from the cache`

### Task 13: Time on stored pages

**Files:**
- Create: `packages/frontend/hooks/use-now.ts`, `packages/frontend/hooks/use-live-race.ts`, `packages/frontend/components/f1/standings/season-stage.tsx`
- Modify: `components/f1/calendar/calendar-cockpit.tsx`, `components/f1/race-schedule.tsx`, `components/f1/round-selector.tsx`, `components/f1/sections/standings-content.tsx`, `components/f1/countdown-widget.tsx`, `hooks/useLiveNextRace.ts`, `lib/calendar-utils.ts`
- Test: `packages/frontend/test/time-on-page.test.ts`

**Interfaces:**
- Produces: `useNow(renderedAt: number): number` (the build time during hydration, then the real time, updated every 60 s); `useLiveRace(race: Race): Race` (asks `/api/races/{season}/{round}` in the browser only while the race has no results and starts within 7 days); `completedRounds(races: Race[], now: number): number[]`.

- [ ] **Step 1: Write failing tests** for the pure parts:
  - `renderToString` with `renderedAt` 2027-03-06 gives the same HTML when the clock says 2027-03-08 (Review Focus 5). No DOM is installed, so the hydration itself is proved in Step 4.
  - `completedRounds` at the two moments gives `[]` and `[1]`.
  - `useLiveNextRace`: when the browser request answers 404, the finished race is not kept. Move the choice into a pure function `chooseNextRace(initial, data, error)` and test that.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with `useSyncExternalStore`. Pages pass `renderedAt`. The standings page sends the whole schedule to the round selector, which filters in the browser. If the home page has no next race in the browser but was built with one, show the section's existing empty state until the next refresh brings the recap.
- [ ] **Step 4: Run.** Expected: pass. Then open a stored calendar and standings page in a browser with its clock set two days ahead: the finished race is marked and the console has no hydration warning.
- [ ] **Step 5: Commit** `feat(frontend): compute race status when the page is viewed`

### Task 14: Links and navigation

**Files:**
- Modify: every file listed by `grep -rnE "season=|\?team=" packages/frontend/{app,components,lib} --include=*.ts --include=*.tsx`, except backend request paths in `lib/api.ts`; `components/f1/navbar.tsx`, `components/f1/season-selector.tsx`, `components/f1/round-selector.tsx`, `lib/calendar-links.ts`, `lib/ics-generator.ts`, `scripts/warm-pages.mjs`
- Test: `packages/frontend/test/links.test.ts`

**Interfaces:**
- Consumes: `seasonPath`, `stripSeason`, `CALENDAR_LINKS_USE_NEW_FORM`.
- Produces: `isActiveItem(pathname: string, item: { href: string; aliases?: string[] }): boolean` in `lib/routes.ts`; `SeasonSelector` takes `page: SeasonPage` and optional `team`.

- [ ] **Step 1: Write failing tests:**
  - `isActiveItem`: `/2025/standings`, `/current/standings` and `/standings` activate Standings; `/` and `/current` activate only Dashboard; `/drivers/norris` activates Teams & Drivers.
  - Changing the season keeps the page: on `/2025/reliability/ferrari` to `/2024/reliability/ferrari`, on `/2025/calendar/5/laps` nothing changes from today's behaviour (no selector there).
  - Calendar links: old form with the flag off, `/2027/calendar/5` with it on; the feed `UID`s are identical in both cases.
  - No source file outside `lib/api.ts`, `lib/routes.ts` and the two calendar files contains `?season=` or `&season=`, except the back link of the team profile.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The team profile link keeps `?from=reliability&season=2025`; its back link leads to `/2025/reliability`.
- [ ] **Step 4: Run.** Expected: pass.
- [ ] **Step 5: Commit** `feat(frontend): use season addresses in links and navigation`

### Task 15: Check and pull request 2

- [ ] **Step 1: README:** addresses, refresh, `REFRESH_SECRET`, page table (ISR instead of SSR), removed refresher. Commit `docs: describe season addresses and the refresh`.
- [ ] **Step 2: Run all checks** from WORKFLOW.md section 5.
- [ ] **Step 3: Check locally** with `next build` and `next start` against a local backend with empty `UPSTASH_*`: open each page, stop the backend, call `POST /api/refresh`, open each page twice. Expected: 200 with the earlier data every time.
- [ ] **Step 4: Look at each page** at 1440, 768 and 375 px with a clean console. Compare with the live site. Show the owner.
- [ ] **Step 5: `/code-review high`,** answer each finding, combine commits, ask the owner to approve the push.
- [ ] **Step 6: On the preview** (it uses the deployed backend from part 1): the second request to each address in section 5 of the spec has `X-Vercel-Cache: HIT` and a first byte within 1 s; every old address in the Task 9 table arrives at the right page; the invalid addresses from Task 12, step 5 answer 404.
- [ ] **Step 7: Switched-off backend on a preview.** The spec asks for this on Vercel. It needs a backend that can be stopped, and a second Render service would use up the free hours. Offer the owner a temporary tunnel to the local backend; it exposes that local server to the internet while it runs, so it needs their approval. Without it, report that only the local check and the Task 1 proof cover this case.

---

## Part 3. Release

### Task 16: Go live

- [ ] **Step 1: The owner** sets the same `REFRESH_SECRET` in Vercel and Render, and `FRONTEND_URL=https://purple-sector-54.vercel.app` in Render. Check first that `ALLOWED_ORIGINS` covers every origin in use, because `FRONTEND_URL` joins the same list.
- [ ] **Step 2: The owner** merges pull request 2. After the deploy repeat Task 15, step 6 on the live site.
- [ ] **Step 3: The owner** adds the cron-job.org job: `POST https://purple-sector-93ui.onrender.com/api/admin/refresh`, every 10 minutes, header `x-refresh-secret`. The `/api/health` job stays.
- [ ] **Step 4: Watch the first runs** in the Render log: 202 answers, warming that moves on from run to run, no repeated 429 pauses. Then, with the owner's approval, delete the key `f1:refresh:state:v1` once. Expected: one core refresh, then all current profiles in batches over several runs, then warming. Race details follow only within 7 days after a race.
- [ ] **Step 5: After a week** check Vercel usage (invocations, ISR) and Upstash (bandwidth, commands). If all is well, set `REDIRECT_STATUS = 308` and `CALENDAR_LINKS_USE_NEW_FORM = true`, update their tests, and open a small pull request `feat(frontend): make the season redirects permanent`.
- [ ] **Step 6: After the first session of 2027** check that its results appeared, and how long after Jolpica published them.
