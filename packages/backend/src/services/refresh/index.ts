import { getCurrentSeason } from '../../utils/season';
import { backgroundRequestCount, BackgroundPausedError, runInBackground, takeOverBackgroundRequests } from '../background';
import { cache, isRedisMissing } from '../cache';
import { detect } from './detection';
import { logFailure } from './failure';
import { SeasonListsBehindError } from './season-lists';
import { isSiteConfigured, siteVersion } from './site';
import {
  areProfilesDue,
  hasNewDetails,
  isCoreWaiting,
  planCore,
  refreshCore,
  refreshDetails,
  refreshProfiles,
  rememberFailedCore,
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

/** The state as far as the run has come. */
interface Progress {
  state: RefreshState;
  save: (next: RefreshState) => Promise<void>;
}

async function refresh(now: number): Promise<void> {
  const stored = await loadStoredState();
  if (!stored) {
    console.warn('[Refresh] Skipped, because Redis is not connected.');
    return;
  }
  takeOverBackgroundRequests(stored.spentAt);
  let requestsSaved = backgroundRequestCount();
  const progress: Progress = {
    state: stored,
    save: async (next) => {
      progress.state = next;
      requestsSaved = backgroundRequestCount();
      await saveState(next);
    },
  };
  try {
    await runStages(progress, now);
  } finally {
    // Every save holds the spent requests. Those after the last one would be forgotten by a restart.
    if (backgroundRequestCount() !== requestsSaved) await progress.save(progress.state);
  }
}

async function runStages(progress: Progress, now: number): Promise<void> {
  const { save } = progress;
  const season = getCurrentSeason();
  const findings = await detect(progress.state, season, now);
  const planned = planCore(progress.state, findings, now);
  const isWaiting = planned !== null && isCoreWaiting(progress.state, findings, now);
  const rounds = isWaiting ? null : planned;
  const haveStandingsChanged = findings.standings && findings.standings.hash !== progress.state.standings;
  const canRenewProfiles = () => !(isWaiting && haveStandingsChanged) && areProfilesDue(progress.state, now);
  const hasWork =
    rounds !== null ||
    findings.details.some((found) => hasNewDetails(progress.state, found, season)) ||
    canRenewProfiles();
  // Warming needs the version too, and asks for it itself after a run without work
  const version = hasWork ? await askSite() : undefined;
  // Nothing is remembered, so the next run finds the same work
  if (hasWork && version === undefined) return;

  await runInBackground(
    async () => {
      let hasCoreFailed = false;
      if (rounds) {
        try {
          await save(await refreshCore(progress.state, findings, season, rounds, now));
        } catch (err) {
          hasCoreFailed = true;
          logFailure('Core stage', err);
          if (!(err instanceof SeasonListsBehindError)) await save(rememberFailedCore(progress.state, findings, now));
        }
      } else if (findings.sessions.length > 0 && !isWaiting) {
        // Not while the core stage waits: sessions noted as checked would hide its reason until the next day
        await save(rememberSessions(progress.state, findings, now));
      }

      for (const found of findings.details) {
        try {
          await save(await refreshDetails(progress.state, found, season, now));
        } catch (err) {
          logFailure(`Details of round ${found.round}`, err);
          await save(rememberFailedDetails(progress.state, found.round, season, now));
        }
      }

      // Profiles show the standings, so they follow a successful core stage
      if (!hasCoreFailed && canRenewProfiles()) {
        try {
          await refreshProfiles(progress.state, now, save);
        } catch (err) {
          logFailure('Profiles', err);
        }
      }
    },
    { fresh: true }
  );
  // Outside of the fresh context, because copies are good enough. A run with new core data has done enough already.
  if (rounds) return;
  const warmed = await warmStep(progress.state, now, version);
  if (warmed !== progress.state) await save(warmed);
}
