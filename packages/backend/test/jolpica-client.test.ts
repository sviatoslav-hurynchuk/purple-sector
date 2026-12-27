import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jolpicaFetch } from '../src/services/jolpica/client';

test('names itself to Jolpica, which answers 403 to the default "node" user agent', async () => {
  const original = globalThis.fetch;
  let userAgent: string | null = null;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    userAgent = new Headers(init?.headers).get('user-agent');
    return new Response('{}');
  }) as typeof fetch;
  try {
    await jolpicaFetch('/2026');
  } finally {
    globalThis.fetch = original;
  }
  assert.match(userAgent ?? '', /^[\w-]+\/\d/);
});
