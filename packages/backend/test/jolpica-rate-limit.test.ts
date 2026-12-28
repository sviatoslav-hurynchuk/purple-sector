import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { jolpicaFetch } from '../src/services/jolpica/client';

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

const OK = () => Response.json({ MRData: {} });
const limited = (retryAfter: string) => new Response(null, { status: 429, headers: { 'retry-after': retryAfter } });

/** Answers each request with the next reply, then with success. Returns the start time of every request. */
function reply(...replies: Response[]): number[] {
  const starts: number[] = [];
  globalThis.fetch = (async () => {
    starts.push(Date.now());
    return replies.shift() ?? OK();
  }) as typeof fetch;
  return starts;
}

test('waits as long as Jolpica asks when the pause is short', async () => {
  const starts = reply(limited('2'));
  await jolpicaFetch('/short');
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 1950, `retried after ${Math.round(starts[1] - starts[0])} ms`);
});

test('a request waiting out a short pause is not sent when a long one begins', async () => {
  let sent = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    sent++;
    if (!String(input).includes('/slow')) return limited('1');
    await new Promise((r) => setTimeout(r, 800));
    return limited('600');
  }) as typeof fetch;
  const results = await Promise.allSettled([jolpicaFetch('/slow'), jolpicaFetch('/waiting')]);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected']);
  assert.equal(sent, 2);
});

test('sends nothing during a long pause and works again after it', async () => {
  const now = Date.now() + 700_000; // After the pause of the previous test
  mock.timers.enable({ apis: ['Date'], now });
  try {
    const starts = reply(limited('600'));
    await assert.rejects(jolpicaFetch('/long'), /429/);
    assert.equal(starts.length, 1, 'the limited request is not repeated');
    await assert.rejects(jolpicaFetch('/other'), /429/);
    assert.equal(starts.length, 1, 'other requests are not sent either');
    mock.timers.setTime(now + 601_000);
    await jolpicaFetch('/after');
    assert.equal(starts.length, 2);
  } finally {
    mock.timers.reset();
  }
});

test('does not send waiting requests all at once after a pause', async () => {
  // Real timers fire late on a busy computer, which changes the gaps between requests
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() + 1_400_000 }); // After the pause of the previous test
  try {
    const starts = reply(limited('1'), limited('1'));
    let finished = false;
    const requests = Promise.all(['/a', '/b', '/c', '/d'].map((path) => jolpicaFetch(path))).finally(() => (finished = true));
    for (let i = 0; i < 1000 && !finished; i++) {
      mock.timers.tick(10);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(finished, 'all requests are answered within 10 seconds');
    await requests;
    assert.equal(starts.length, 6);
    for (let i = 3; i < starts.length; i++) {
      const gap = starts[i] - starts[i - 1];
      assert.ok(gap >= 200, `request ${i + 1} came ${Math.round(gap)} ms after the previous one`);
    }
  } finally {
    mock.timers.reset();
  }
});
