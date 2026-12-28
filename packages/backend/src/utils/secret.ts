import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Compares in constant time. Digests, because timingSafeEqual needs equal lengths and must not reveal the real one.
 * An unset secret refuses everybody. It is trimmed like the one the site gets.
 */
export function isValidSecret(given: unknown, expected: string | undefined): boolean {
  const secret = expected?.trim();
  if (!secret || typeof given !== 'string') return false;
  return timingSafeEqual(digest(given), digest(secret));
}
