import type { Request, Response } from 'express';

export const DEFAULT_STALE_WHILE_REVALIDATE_SECONDS = 30;

/**
 * Sets standardized Cache-Control headers with stale-while-revalidate for CDN & browser edge caching.
 *
 * @param res Express Response object
 * @param maxAgeSeconds Fresh duration in seconds (max-age, s-maxage)
 * @param staleWhileRevalidate Grace period in seconds for background revalidation (default: 30s)
 */
export function setCacheHeaders(
  res: Response,
  maxAgeSeconds: number,
  staleWhileRevalidate: number = DEFAULT_STALE_WHILE_REVALIDATE_SECONDS
): void {
  res.setHeader(
    'Cache-Control',
    `public, max-age=${maxAgeSeconds}, s-maxage=${maxAgeSeconds}, stale-while-revalidate=${staleWhileRevalidate}`
  );
}

/**
 * The frontend stores what it gets with status 200 for weeks, so it asks with `?strict=1` to get an
 * error instead of incomplete data.
 */
export function isStrict(req: Request): boolean {
  return req.query['strict'] === '1';
}

/**
 * Explicit no-store cache header to prevent caching errors or sensitive data.
 */
export function setNoStoreCacheHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
}

export function sendIncomplete(res: Response): void {
  setNoStoreCacheHeaders(res);
  res.status(503).json({ error: 'The data is incomplete at the moment. Try again later.' });
}
