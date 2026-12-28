import { getCurrentSeason } from '../../utils/season';
import { BackgroundPausedError, runInBackground, takeOverBackgroundRequests } from '../background';
import { cache, isRedisMissing } from '../cache';
import { detect } from './detection';
import { logFailure } from './failure';
import { isSiteConfigured, siteVersion } from './site';
import {
  areProfilesDue,
  hasNewDetails,
  planCore,
  refreshCore,
  refreshDetails,
  refreshProfiles,
  rememberFailedDetails,
  rememberSessions,
} from './stages';
import { loadState, saveState, type RefreshState } from './state';
import { warmStep } from './warming';

let isRunning = false;
let isDroppedCallLogged = false;
let isMissingSettingLogged = false;

/**
 * Looks for new results and renews the data and the pages that depend on them. Called every few minutes.
 * Never rejects. A second call while one is running returns at once, because fresh loads must not overlap.
 */
export async function runRefresh(now: number = Date.now()): Promise<void> {
  if (isRunning) {
    if (!isDroppedCallLogged) console.warn('[Refresh] A call was dropped, because a run is still going.');
    isDroppedCallLogged = true;
    return;
  }
  if (!isSiteConfigured()) {
    if (!isMissingSettingLogged) console.warn('[Refresh] Off: REFRESH_SECRET or FRONTEND_URL is not set.');
    isMissingSettingLogged = true;
    return;
  }

  isRunning = true;
  isDroppedCallLogged = false;
  try {
    await runInBackground(() => refresh(now));
  } catch (err) {
    if (err instanceof BackgroundPausedError) console.log(`[Refresh] Continues in a later run. ${err.message}`);
    else console.error('[Refresh] The run failed:', err instanceof Error ? err.message : err);
  } finally {
    isRunning = false;
  }
}

/** While Redis is away the state is unknown and new data cannot be stored, so a run would only waste requests. */
async function loadStoredState(): Promise<RefreshState | null> {
  if (isRedisMissing()) return null;
  // Only a command shows that Redis is back, and the state itself can be answered from memory
  if (!cache.isConnected()) await cache.get('f1:refresh:ping');
  const state = await loadState();
  return cache.isConnected() ? state : null;
}

/** Asked before anything is loaded, because without the site the loaded data would only use up the budget. */
async function askSite(): Promise<string | undefined> {
  try {
    return await siteVersion();
  } catch (err) {
    console.warn('[Refresh] Waits for the site.', err instanceof Error ? err.message : err);
    return undefined;
  }
}

async function refresh(now: number): Promise<void> {
  const stored = await loadStoredState();
  if (!stored) {
    console.warn('[Refresh] Skipped, because Redis is not connected.');
    return;
  }
  takeOverBackgroundRequests(stored.spentAt);
  let state = stored;
  const save = async (next: RefreshState) => {
    state = next;
    await saveState(next);
  };

  const season = getCurrentSeason();
  const findings = await detect(state, season, now);
  const rounds = planCore(state, findings, now);
  const hasWork =
    rounds !== null ||
    findings.details.some((found) => hasNewDetails(state, found, season)) ||
    areProfilesDue(state, now);
  // Warming needs the version too, and asks for it itself after a run without work
  const version = hasWork ? await askSite() : undefined;
  // Nothing is remembered, so the next run finds the same work
  if (hasWork && version === undefined) return;

  await runInBackground(
    async () => {
      let hasCoreFailed = false;
      if (rounds) {
        try {
          await save(await refreshCore(state, findings, season, rounds, now));
        } catch (err) {
          hasCoreFailed = true;
          logFailure('Core stage', err);
        }
      } else if (findings.sessions.length > 0) {
        await save(rememberSessions(state, findings, now));
      }

      for (const found of findings.details) {
        try {
          await save(await refreshDetails(state, found, season, now));
        } catch (err) {
          logFailure(`Details of round ${found.round}`, err);
          await save(rememberFailedDetails(state, found.round, season, now));
        }
      }

      // Profiles show the standings, so they follow a successful core stage
      if (!hasCoreFailed && areProfilesDue(state, now)) {
        try {
          await refreshProfiles(state, now, save);
        } catch (err) {
          logFailure('Profiles', err);
        }
      }
    },
    { fresh: true }
  );
  // Outside of the fresh context, because copies are good enough. A run with new core data has done enough already.
  if (rounds) return;
  const warmed = await warmStep(state, now, version);
  if (warmed !== state) await save(warmed);
}
