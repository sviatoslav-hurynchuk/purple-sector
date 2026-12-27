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

test('never starts more than 4 Jolpica requests within a second', async () => {
  const starts: number[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    starts.push(performance.now());
    return Response.json({ MRData: {} });
  }) as typeof fetch;
  try {
    await Promise.all(Array.from({ length: 9 }, (_, i) => jolpicaFetch(`/pace/${i}`)));
  } finally {
    globalThis.fetch = original;
  }
  for (let i = 4; i < starts.length; i++) {
    assert.ok(starts[i] - starts[i - 4] >= 1000, `5 requests within ${Math.round(starts[i] - starts[i - 4])} ms`);
  }
});
