import { cache } from '../src/services/cache';

type Route = [match: RegExp, body: unknown];

/**
 * Replaces global fetch so tests never reach Jolpica or OpenF1. Unmatched URLs return an empty list.
 * A number as body answers with that HTTP status, a string is sent as HTML.
 */
export function stubFetch(routes: Route[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    if (/127\.0\.0\.1|localhost/.test(url)) return original(input);
    const hit = routes.find(([match]) => match.test(url));
    const body = hit ? hit[1] : /jolpi/.test(url) ? { MRData: {} } : [];
    if (typeof body === 'number') return new Response(null, { status: body });
    if (typeof body === 'string') return new Response(body, { headers: { 'content-type': 'text/html' } });
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** Records every cache key read or written while still running the real in-memory cache. */
export function recordCacheKeys(): { reads: string[]; writes: string[]; restore: () => void } {
  const original = { get: cache.get, set: cache.set, swr: cache.swr };
  const reads: string[] = [];
  const writes: string[] = [];
  cache.get = ((key: string) => {
    reads.push(key);
    return original.get(key);
  }) as typeof cache.get;
  cache.set = (key, value, ttl) => {
    writes.push(key);
    return original.set(key, value, ttl);
  };
  cache.swr = ((key, fetcher, options) => {
    reads.push(key);
    return original.swr(key, fetcher, options);
  }) as typeof cache.swr;
  return { reads, writes, restore: () => Object.assign(cache, original) };
}
