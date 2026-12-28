# Static season pages: design

Status: **approved by the owner on 2026-12-27**, on the condition that an independent agent review passes. The review of the revised text passed the same day; its four minor remarks (rounds in the core stage, calendar links in the first week, loading data before opening pages, a test for extra data) were added afterwards. Size: L ([WORKFLOW.md](../../../WORKFLOW.md), section 4).

Labels used below: **[Owner]** is a decision made by the owner in the conversation of 2026-12-25 or 2026-12-27. **[Call]** is a choice made by the author that the owner has not confirmed separately. **[Check]** is an assumption that must be proved before code relies on it.

## 1. Why

A visitor waits for the chain Vercel, Render, then Redis or Jolpica on almost every page. Seen: 32.6 s while Render was asleep (2026-12-25), 4.8 s for `/reliability` and 4.3 s for `/standings?season=2020` (one measurement each, 2026-12-27, both `X-Vercel-Cache: MISS`).

The cause is in the code: ten pages read `searchParams`, so Next.js renders them for every request and their `revalidate` value has no effect.

## 2. Goals

1. These pages (`/drivers` is only a redirect) are served from the Vercel cache. A visitor does not wait for Render once a page exists.
2. New results appear about 10 to 15 minutes after Jolpica publishes them. This is a target, not a guarantee. **[Owner: approach; Call: number]**
3. A failed refresh of main data (section 7) never replaces a good page with an empty or partial one.
4. No constant background refresh of data. **[Owner]**
5. The site stays free of charge. **[Owner]**
6. Old links keep working. **[Owner]**

**Not included:** any change to `/live`, visual redesign, new features, moving the backend, storing data as files in the repository.

**This has failed, even if it technically works, if:** a page keeps wrong or empty data for days, the refresh uses up the Jolpica or Redis limits, or a calendar event saved on someone's phone opens an error page.

## 3. Constraints

| Service | Limit | Source |
|---|---|---|
| Jolpica | 4 requests per second, 500 per hour per IP | WORKFLOW.md, section 5 |
| Render free | Sleeps after 15 minutes without requests, takes about a minute to wake; 750 hours a month | render.com/docs/free |
| Upstash free | Bandwidth quota was exceeded in November 2026 | project history |
| Vercel Hobby | 1,000,000 function invocations and 4 CPU-hours a month. A write with unchanged output is not counted. No ISR read or write quota was found in the pages we read | vercel.com/docs |
| cron-job.org | Already calls `/api/health` every 10 minutes; the five visible runs succeeded | owner's screenshot, 2026-12-27 |

- `next build` must succeed without a backend. CI has none.
- Next.js keeps the last good page only when the refresh **throws**. Today many failures are turned into `[]` or `null` (for example `components/f1/sections/standings-content.tsx`, `apiFetchNullable` in `lib/api.ts`), which would be stored as a valid page.
- The backend cache returns stale data first and refreshes it in the background (`services/cache.ts`, `swr`). A Vercel refresh that comes too early would store the old results again.

## 4. Approaches considered

| Approach | Trade-off | Result |
|---|---|---|
| **A. The backend detects new results and tells Vercel** | Fresh for the first visitor and almost no requests between races. Needs a protected address and a shared secret | **Chosen by the owner, 2026-12-27** |
| B. Pages refresh on a timer | Least code. On a quiet site the first visitor after a race can see a table that is days old | Rejected |
| C. Data stored as files, redeploy after each session | Independent of Render. Largest rewrite, and all past seasons must be collected in advance | Rejected |

For the trigger, cron-job.org was chosen over GitHub Actions (delayed or skipped runs, disabled after 60 days without repository activity) and Vercel Cron (once a day on Hobby). **[Owner]**

## 5. Addresses

The season comes first. **[Owner]** A season at the end would clash with `/calendar/5` (a round) and `/constructors/ferrari` (a team).

| Page | New address | Without a season |
|---|---|---|
| Home | none | `/` |
| Standings | `/2025/standings` | `/standings` |
| Standings after a round | `/2025/standings/5` | `/standings/5` |
| Calendar | `/2025/calendar` | `/calendar` |
| Race | `/2025/calendar/5` | `/calendar/5` |
| Laps, pit stops | `/2025/calendar/5/laps`, `/2025/calendar/5/pit-stops` | `/calendar/5/laps`, `/calendar/5/pit-stops` |
| Teams and drivers | `/2025/constructors` | `/constructors` |
| Head-to-head | `/2025/head-to-head` | `/head-to-head` |
| Reliability | `/2025/reliability` | `/reliability` |
| Reliability of a team | `/2025/reliability/ferrari` | `/reliability/ferrari` |
| Profiles | unchanged | `/drivers/norris`, `/constructors/ferrari` |

**Addresses without a season** show the season chosen by the existing rules in `lib/season.ts`: results pages keep the finished season until the new one has standings, and calendar pages open the new calendar once it is published. They answer directly, without a redirect. Their canonical link points to the address with the season. **[Call]**

If the season cannot be found because the backend failed, that is a failure of main data (section 7). Today `lib/season.ts` guesses it from the date, which could store an empty new season over a good page. The existing outage tests change with this requirement.

**Old links** redirect to the new addresses, temporarily (307) in the first week and permanently (308) after it: **[Owner: must work; Call: details]**
- `?season=2025` moves into the path on every page in the table, including rounds, laps and pit stops.
- `/standings?season=2025&round=5` leads to `/2025/standings/5`, `/reliability?season=2025&team=ferrari` to `/2025/reliability/ferrari`. Without a season they lead to `/standings/5` and `/reliability/ferrari`. A permanent redirect must never contain a guessed season, because browsers remember it forever.
- `/head-to-head?season=2025&team=ferrari` leads to `/2025/head-to-head?team=ferrari`.
- A parameter that moved into the path does not remain in the query; all others do. Redirects in `next.config` pass the whole query on, so they may not be enough alone.
- `/drivers` and `/drivers?season=2025` lead to the matching constructors page, as today.
- `/constructors/ferrari?from=reliability&season=2025` is **not** redirected: there `season` only serves the back link.

**Parameters that stay in the query** and are read in the browser: `team` on head-to-head, `lap` on laps, `from` and `season` on a team profile, `from` on the reliability of a team (the link back to the profile).

**Invalid addresses:** a season before 1950 or after `getMaxYear()`, a round outside 1 to 50, or a non-number gives a 404 without calling the backend. Today such seasons are silently replaced with the nearest valid one. **[Call]**

All links in the site, the calendar feed and the Google/Outlook links use the new form (calendar links one week later, see section 12). Event identifiers (`UID`) in the feed do not change, otherwise subscribers would get duplicates. The navigation highlights the right item on both forms.

The `mock` and `mockScheduleChange` test parameters keep working on the home page through its browser hook. They stop working on the race page. **[Call]**

## 6. How pages are stored

| Pages | Built | Refreshed |
|---|---|---|
| Current season, addresses without a season, current profiles | In advance, section 8 | After new results, plus once a day as a safety net |
| Next season, offered from October | On the first visit | Once a day |
| Previous season | In advance, section 8 | Every 30 days |
| Older seasons, other profiles | On the first visit **[Owner]** | Every 30 days |

**Current profiles** are the drivers and teams in the Jolpica lists or standings of the current season, plus those in the code registry, which is written for 2026 and does not know later rookies or replacements.

**404 pages** live at most one day, so that a season, race or driver that appears later is not hidden.

The daily refresh is started by the backend (section 8), which first renews its own data. It also covers calendar changes, late corrections and the change of year. Pages have their own one-day lifetime too, in case cron stops completely; the backend may then answer with data up to a day old, so changes can take about two days. The 30 days match Vercel, which drops a page nobody opened for 31 days. **[Call]**

No page is built during `next build`; pages are built on request.

**Suggested mechanism for addresses without a season:** internally rewrite `/standings` to `/current/standings`, where the season part accepts `current`. A plain static `/standings` or `/` would be built during `next build` and would fail or store an empty page. The builder may choose another way with the same behaviour.

**Time in stored pages.** Anything that depends on "now" must be right when the page is viewed, not when it was built: the countdown, session status, the "next race" mark and which races are finished. Compute these in the browser. The page of the upcoming race also shows start time changes from OpenF1, so it must read them in the browser, as the home page already does. The list of years in the season selector may lag by one refresh.

## 7. Errors

Each page has **main** data and, on some pages, **extra** data.

| Page | Main | Extra |
|---|---|---|
| Home | Next race or season recap, both standings | none |
| Standings, calendar, constructors, head-to-head, reliability | Everything they show | none |
| Race | Race detail | OpenF1 data (radio) |
| Laps | Race detail, laps | Pit stops, OpenF1 data |
| Pit stops | Race detail, pit stops | OpenF1 data |
| Team profile | Profile, both standings | none |
| Driver profile | Profile | none |

1. **Main data failed** (network, timeout, 429, 5xx): the render throws. The last good page stays. If there is none yet, the visitor sees the existing error page with a retry, and nothing is stored.
2. **Main data does not exist** (404, or an empty list such as standings before the first race): a normal page with its empty state, or a 404 page for an unknown race or driver.
3. **Extra data failed:** the main content is still shown, and the page is refreshed on the first visit after 5 minutes. This may replace a page that had the extra data. The full OpenF1 answer is megabytes per race, so it must not be read from Redis on each visit. The race page needs only the radio highlights, so a small separate answer is enough there.
4. **Partial main data** (an incomplete driver or team profile, standings whose title check failed) counts as failed: the render throws and the last good page stays. If the backend answers partially for a long time, a page that was never built stays unavailable; an incomplete page is not stored.

"Failed" and "does not exist" must stay separate on both sides:
- **Frontend:** `apiFetchOr404` in `lib/api.ts` already does this, `apiFetchNullable` does not.
- **Backend, team profile:** `getConstructorProfile` (`services/jolpica/constructors.ts`) turns every failed request into `null`. A known team then gets fallback numbers with status 200, and any other team a 404, which would be stored for 30 days. It needs the same treatment as the driver profile: mark it incomplete, or fail.
- **Backend, standings:** a failed title check returns 200 with `championship: null` (`routes/standings.ts`), and the page would lose the champion mark. The frontend must recognise this, but only for the latest standings with a non-empty list. After a chosen round `null` is normal.

## 8. Refresh

### Trigger
A second cron-job.org job calls a new protected backend address every 10 minutes, for example `POST /api/admin/refresh`. The existing `/api/health` job stays unchanged. **[Owner: this split; Call: address]**

The backend answers at once with 202 and works in the background, because the call may hit a time limit while Render wakes up. If the previous run is still going, the new call does nothing.

### What one run does
1. **Is there a reason to check?** Look at the current schedule for a qualifying, sprint or race that should have ended. Practice and sprint qualifying are not checked. **[Check: Jolpica has no results for them]**
   - Up to 12 hours after the end: check on every run.
   - From 12 hours to 7 days: check once a day.
   - Otherwise make no request to Jolpica for results.
2. **Has anything changed?** Read from Jolpica, past the cache, only the results of that session and both standings: at most 5 requests per run, 30 an hour. Compare the content with the last state sent to Vercel, because standings can be published later than results and can be corrected.
3. **Refresh in stages.** Each stage updates the backend cache, tells Vercel which pages are outdated, opens those pages and is remembered on its own. A failed stage is tried again by the next run and does not hold back the others.

| Stage | Data | Pages | Starts |
|---|---|---|---|
| **Core** | Next race, session results, standings, title status, head-to-head, reliability | Home, standings, race, calendar, head-to-head, reliability, constructors | Results or standings changed |
| **Race details** | Laps, pit stops, OpenF1 race data | Race, laps and pit stops of that race | Each became available. Checked separately after a race, at the same intervals as in step 1 |
| **Profiles** | Current drivers and teams | Their profiles | Standings changed, once the core stage is done |

The 10 to 15 minute target applies to the core stage.

Rules for every stage:
- The backend must return the new data **before** Vercel is told. This includes the `f1:swr:*` copies and the "not available" markers.
- If a request fails, the old value stays available. The present cache can either serve the old value or delete it, so this needs a new operation.
- Vercel is told through a protected `POST` route in the frontend.
- The remembered state must survive a Render restart, so it lives in Redis. If Redis is empty, one extra refresh is acceptable.

**Once a day** the core stage runs without a detected change. It then also renews the schedule, and of the race pages only the latest and the upcoming one. After a session the core stage refreshes the page of that race. All other race pages rely on their one-day lifetime. Profiles rely on their own one-day lifetime between changes.

### After a deploy
A new frontend deploy may start with no stored pages **[Check]**. On each run the backend asks the frontend for its version. If it changed, the backend opens the pages of the current and the previous season: first the list pages, then the races, then the current profiles. Laps and pit stops are not opened in advance, because their data is megabytes per race and counts towards the Redis quota. The only exception is the newest race, once, in its own stage. **[Call]**

### Pace
All background work together makes at most 200 Jolpica requests an hour, which leaves the rest to visitors. It stops when Jolpica answers 429 and continues in a later run. The backend loads data into its own cache, within this budget, before it opens a page. Otherwise the requests caused by opening pages would look like visitors and escape the limit. The order is: core stage, race details, profiles, warming after a deploy. **[Call]**

Estimated from the code, not measured: a full refresh after a race costs about 160 to 185 requests, of which profiles are about 120 to 145. Profiles may therefore take more than an hour.

### What is removed
- `CacheRefresherService` and its start in `index.ts`.
- From `warmCache()` at start: team and driver profiles, laps and pit stops. It keeps the next race, the schedule and both standings. The schedule is needed for `isRaceWeekend()`.
- `scripts/warm-pages.mjs` stays as a manual tool with the new addresses.

The session watcher and the live engine do not change.

### Security
One new secret, `REFRESH_SECRET`, protects both addresses. It is not `ADMIN_CACHE_KEY`, which can also erase the cache. It travels in a header, never in the URL or logs, and is compared in constant time. If it is not set, both addresses refuse every request. The frontend route accepts only known scopes (core, race details, profiles) with a valid season and, for race pages, a valid round, not free paths. New laps of one race must not mark the laps of every race outdated.

## 9. Bug included: Antonelli's profile

`getDriverProfile` (`services/jolpica/drivers.ts`) keeps a profile for only 60 s when `seasonHistory` is shorter than `expectedSeasonsCount`. Jolpica lists 2024 for Antonelli but has no standings for it, so the profile is rebuilt again and again.

Expected: a season that Jolpica answered with no standing is a complete answer, and the profile gets the normal lifetime. A season whose request failed still makes the profile incomplete and keeps it for one minute. The test comes first.

## 10. Prove first

These come before the rest of the work, on a Vercel preview with a small test page. If one fails, stop and return to this document.

1. After a page is marked outdated and the backend fails, the last good page is still served. The documentation promises it for errors during a refresh, but says `revalidateTag(tag, { expire: 0 })` never serves stale content, so that form must not be used.
2. One refresh is enough to get new data. Next.js stores pages and `fetch` answers separately, and an old answer must not end up in a new page.
3. A rewritten address such as `/standings` is served from the cache, and `next build` passes without a backend.
4. Whether stored pages survive a new deploy.
5. What a visitor sees when a page fails on its very first build: the section's `error.tsx` or the general 500 page. A plain 500 page without a way to retry is not acceptable.

### Results, 2026-12-28

Measured on a Vercel preview with a small test page (Next.js 16.2.10).

| # | Result |
|---|---|
| 1 | Passed. While the source failed, three visits in a row got the last good page. New data appeared after the source recovered |
| 2 | Passed. One refresh was enough; new data was there after about 2 s in five trials. The mark itself takes effect after 0.5 to 0.9 s, and one page opened immediately was still treated as fresh. So the backend waits 5 s between telling Vercel and opening the pages |
| 3 | Passed. The rewritten address was a `HIT`, and the build passes without a backend |
| 4 | Stored pages do **not** survive a deploy: every page was built again. The warming in section 8 is needed. For a few seconds after the switch, visitors can still get the old deployment |
| 5 | `error.tsx` and `global-error.tsx` are not used for a failed first build. A static `pages/500.tsx` is shown and offers a retry |

Also confirmed: an address checked in a layout gives a real, stored 404; a page's shorter lifetime works; the deployment id can be read at run time.

## 11. Done when

Automated tests, with a fixed clock and no real external calls:
- each old address leads to its new one, including the exception for team profiles;
- invalid seasons and rounds give 404 without a backend call;
- a failure of main data throws, and 404 or an empty list does not;
- no session has ended: no results request; new results: one refresh; the same results again: none; standings changed later: one more;
- Vercel cannot be reached: the state is not remembered and the next run tries again;
- a missing or wrong secret is refused on both addresses;
- the backend cache holds new data before Vercel is called, and keeps the old data if a request fails;
- a failed profile or OpenF1 request does not delay the core stage;
- laps that appear after the results refresh the laps page;
- a team profile with a failed request is neither a normal profile nor a 404;
- after the last race of the season the home page no longer shows that race as the next one;
- the Antonelli case and its opposite, a failed season;
- event `UID`s in the calendar feed are unchanged;
- background work stops at 200 Jolpica requests an hour and on a 429, and continues later;
- the daily refresh runs once a day without a detected change;
- standings with a failed title check are not stored, while `null` after a chosen round is;
- a failed season lookup throws;
- failed OpenF1 data: the page is shown and gets the 5-minute lifetime, while a 404 gets the normal one;
- a new frontend version starts the warming once.

By hand, on the preview and then on the live site:
- a second request to each of the pages in section 5 has `X-Vercel-Cache: HIT` (or `STALE` during a refresh), and the first byte arrives within 1 s;
- with a preview backend that can be switched off without a new frontend deploy (the backend address is fixed at build time): open the pages, switch it off, mark them outdated, open each twice. They still show their data;
- pages look the same as before at 1440, 768 and 375 px with a clean console;
- after the first deploy, the backend log shows no repeated 429 pauses, and uncached pages do not answer 500 for minutes.

The full path from a real session to a refreshed page can only be seen after the first session of 2027. Until then it is proved by tests and by one manual run with the remembered state cleared.

## 12. Release

1. The owner adds `REFRESH_SECRET` in Vercel and Render, and the site address (`https://purple-sector-54.vercel.app`) as `FRONTEND_URL` in Render if it is not there yet. That variable also feeds the CORS list, so check that `ALLOWED_ORIGINS` still covers every origin in use.
2. Deploy the **backend first**, then the frontend. The backend changes must stay compatible with the old frontend, and the refresh does nothing until step 3. In the opposite order, new pages would be built from old backend answers (fallback team numbers, a missing radio address) and kept for up to 30 days. For the same reason the preview must use a backend with the new code.
3. The owner adds the second cron-job.org job: `POST`, every 10 minutes, with the secret in a header.
4. After a week without problems, check the Vercel and Upstash usage pages make the redirects permanent, and switch the calendar links to the new form.

To go back, disable the second cron job. Pages then refresh by their own one-day lifetime, with changes visible in up to about two days. If the frontend itself is rolled back in the first week, the old addresses work again, because the redirects are still temporary. After that, a rollback must keep the new addresses. Calendar events keep the old link form during the first week, because an event saved on a phone cannot be corrected later.

The README gets the new addresses, the refresh, the new variable and the correct site address. It now names `purple-sector-sviatoslav.vercel.app`, which answers `DEPLOYMENT_NOT_FOUND`. The same old address in `index.ts` and `.env.example` is corrected too.

## 13. Left to the builder

File layout, names, the caching functions to use, the form of the remembered state, the exact pacing and how work is split into commits, within the behaviour above.
