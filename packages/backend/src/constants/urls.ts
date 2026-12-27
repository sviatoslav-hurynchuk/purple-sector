/**
 * External and internal service URLs and hostname verification.
 */
export const DEFAULT_URLS = {
  /** Jolpica Ergast-compatible REST API endpoint */
  JOLPICA_BASE: process.env.JOLPICA_BASE_URL ?? 'https://api.jolpi.ca/ergast/f1',
  /** OpenF1 real-time & historical telemetry REST API endpoint */
  OPENF1_BASE: process.env.OPENF1_BASE_URL ?? 'https://api.openf1.org/v1',
  /** Official Formula 1 website base */
  F1_OFFICIAL_BASE: 'https://www.formula1.com',
  /** English Wikipedia article base */
  WIKIPEDIA_BASE: 'https://en.wikipedia.org/wiki',
} as const;

/**
 * Sent with every Jolpica request. Jolpica answers 403 to default user agents such as "node",
 * which is what fetch sends in Node.js.
 */
export const JOLPICA_USER_AGENT = 'f1-dashboard/1.0';

const TEAM_RADIO_ORIGIN = 'https://livetiming.formula1.com';
/** Letters may be accented, as in "São_Paulo_Grand_Prix". */
const TEAM_RADIO_PATH = /^\/static(\/[\p{L}\p{N}_.-]+)+\/TeamRadio\/[\p{L}\p{N}_.-]+\.mp3$/u;

/**
 * Returns the canonical address of a team radio clip, or null for any other URL.
 * Query, fragment and percent-encoding variants of one clip give the same address, so it is cached once.
 */
export function parseTeamRadioUrl(rawUrl: string): string | null {
  try {
    const { origin, pathname } = new URL(rawUrl);
    const path = decodeURIComponent(pathname);
    if (origin !== TEAM_RADIO_ORIGIN || !TEAM_RADIO_PATH.test(path)) return null;
    const clip = new URL(path, TEAM_RADIO_ORIGIN);
    // Encoded ".." segments only take effect now, so the path must still be the one that was checked
    return decodeURIComponent(clip.pathname) === path ? clip.href : null;
  } catch {
    return null;
  }
}
