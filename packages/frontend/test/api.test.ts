import { afterEach, expect, test, vi } from 'vitest';
import { getDriverProfile } from '@/lib/api';

afterEach(() => vi.unstubAllGlobals());
const backendAnswers = (status: number) =>
  vi.stubGlobal('fetch', async () => new Response('{}', { status }));

test('an unknown driver is null, so the page can say "not found"', async () => {
  backendAnswers(404);
  expect(await getDriverProfile('nobody')).toBeNull();
});

test('a backend failure is an error, not an unknown driver', async () => {
  backendAnswers(500);
  await expect(getDriverProfile('senna')).rejects.toThrow('500');
});
