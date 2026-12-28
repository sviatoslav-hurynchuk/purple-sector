/** Requests to the frontend: which stored pages are outdated, and opening them so that they are built again. */

export type RefreshScope =
  | { scope: 'core'; season: string; rounds: string[] }
  | { scope: 'details'; season: string; round: string }
  | { scope: 'profiles'; drivers: string[]; teams: string[] }; // 1 to 3 ids together

/** Wait between markOutdated and openPages. A page opened at once can still count as fresh and is then not rebuilt. */
export const MARK_DELAY_MS = 5000;

const REFRESH_TIMEOUT_MS = 15_000;
/** Building a page can take a while, but a silent site must not hold up the run. */
const PAGE_TIMEOUT_MS = 20_000;

/** Read on every call, because dotenv fills the environment after the modules are loaded. */
function siteSettings(): { base: string; secret: string } | null {
  const base = (process.env.FRONTEND_URL ?? '').split(',')[0].trim().replace(/\/+$/, '');
  const secret = (process.env.REFRESH_SECRET ?? '').trim();
  return secret && /^https?:\/\/[^/]/.test(base) ? { base, secret } : null;
}

export function isSiteConfigured(): boolean {
  return siteSettings() !== null;
}

/** Sends a request and reads the whole answer within the time limit. Throws unless the answer is 2xx. */
async function request(path: string, timeoutMs: number, withSecret: boolean, init: RequestInit = {}): Promise<string> {
  const settings = siteSettings();
  if (!settings) throw new Error('FRONTEND_URL or REFRESH_SECRET is not set.');
  const failed = (reason: string) => new Error(`The site did not accept ${init.method ?? 'GET'} ${path}: ${reason}`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status: number;
  let body: string;
  try {
    const res = await fetch(`${settings.base}${path}`, {
      ...init,
      headers: withSecret ? { 'content-type': 'application/json', 'x-refresh-secret': settings.secret } : undefined,
      // A redirect to another host would take the secret with it
      redirect: withSecret ? 'error' : 'follow',
      signal: controller.signal,
    });
    status = res.status;
    body = await res.text();
  } catch (err) {
    // Only the kind of the error: the message about an invalid header contains the secret
    throw failed(controller.signal.aborted ? `no answer within ${timeoutMs} ms` : err instanceof Error ? err.name : 'error');
  } finally {
    clearTimeout(timer);
  }
  if (status < 200 || status > 299) throw failed(`HTTP ${status}`);
  return body;
}

export async function markOutdated(target: RefreshScope): Promise<void> {
  await request('/api/refresh', REFRESH_TIMEOUT_MS, true, { method: 'POST', body: JSON.stringify(target) });
}

/** Changes with every frontend deploy. */
export async function siteVersion(): Promise<string> {
  const { version } = JSON.parse(await request('/api/refresh', REFRESH_TIMEOUT_MS, true)) as { version?: unknown };
  if (typeof version !== 'string' || !version) throw new Error('The site did not name its version.');
  return version;
}

/**
 * Opens pages one at a time and returns those that failed. They are only logged: the next visitor or their own lifetime
 * renews them.
 */
export async function openPages(paths: string[]): Promise<string[]> {
  const failed: string[] = [];
  for (const path of paths) {
    try {
      await request(path, PAGE_TIMEOUT_MS, false);
    } catch (err) {
      console.warn('[Refresh] Page not opened.', err instanceof Error ? err.message : err);
      failed.push(path);
    }
  }
  return failed;
}

/** Address with the season, then the one without it, which visitors open for the current season. */
export const bothForms = (season: string, page: string) => [`/${season}${page}`, page];

export function corePaths(season: string, rounds: string[]): string[] {
  return [
    '/',
    '/standings',
    `/${season}/standings`,
    ...rounds.flatMap((round) => bothForms(season, `/calendar/${round}`)),
    ...['/calendar', '/head-to-head', '/reliability', '/constructors'].flatMap((page) => [page, `/${season}${page}`]),
  ];
}

export function detailsPaths(season: string, round: string): string[] {
  return ['', '/laps', '/pit-stops'].flatMap((page) => bothForms(season, `/calendar/${round}${page}`));
}
