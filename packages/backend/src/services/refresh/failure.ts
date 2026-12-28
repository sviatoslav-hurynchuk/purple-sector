import { BackgroundPausedError } from '../background';

/** A pause ends the whole run. Anything else concerns only one part, which the next run tries again. */
export function logFailure(part: string, err: unknown): void {
  if (err instanceof BackgroundPausedError) throw err;
  console.warn(`[Refresh] ${part} failed:`, err instanceof Error ? err.message : err);
}
