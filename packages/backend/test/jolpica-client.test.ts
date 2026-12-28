import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { runInBackground } from '../src/services/background';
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

// ── Pace ─────────────────────────────────────────────────────────────────────

interface Start {
  path: string;
  at: number;
}

/** Runs on a mocked clock and returns when each request left. A late timer sees the clock at the end of its tick. */
async function record(
  work: (starts: Start[]) => Promise<unknown>,
  { lateTicks = [], answer = () => Response.json({ MRData: {} }) }: { lateTicks?: number[]; answer?: (path: string) => Response } = {}
): Promise<Start[]> {
  const original = globalThis.fetch;
  const starts: Start[] = [];
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2027-05-03T12:00:00Z') });
  mock.timers.tick(DAY * ++runs); // The queue remembers the last request of the previous test
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const path = String(input).match(/f1(\/.*)\.json/)![1];
    starts.push({ path, at: Date.now() });
    return answer(path);
  }) as typeof fetch;
  try {
    let finished = false;
    const done = work(starts).finally(() => (finished = true));
    for (let i = 0; i < 20_000 && !finished; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(lateTicks.includes(i) ? 150 : 10);
    }
    assert.ok(finished, 'all requests are answered');
    await done;
  } finally {
    globalThis.fetch = original;
    mock.timers.reset();
  }
  return starts;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
let runs = 0;
const fetchAll = (name: string, count: number) =>
  Promise.all(Array.from({ length: count }, (_, i) => jolpicaFetch(`/${name}/${i}`)));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Timers are late on a busy computer. The first late one here holds up the second request, but not those after it. */
for (const lateTicks of [[], [25], [25, 90, 140]]) {
  test(`never starts more than 4 Jolpica requests within a second (${lateTicks.length} late timers)`, async () => {
    const starts = (await record(() => fetchAll('pace', 9), { lateTicks })).map(({ at }) => at);
    assert.equal(starts.length, 9);
    for (let i = 4; i < starts.length; i++) {
      assert.ok(starts[i] - starts[i - 4] >= 1000, `5 requests within ${Math.round(starts[i] - starts[i - 4])} ms`);
    }
  });
}

/**
 * 4 s after the last request of anybody, and only while fewer than 15 of anybody left within the last minute. Except
 * after 20 s without a background request, for tests in which one is always waiting.
 */
function assertBackgroundPace(starts: Start[]): void {
  let lastBackgroundAt = Infinity;
  starts.forEach(({ path, at }, i) => {
    if (!path.startsWith('/background')) return;
    const hasWaited = at - lastBackgroundAt >= 20_000;
    lastBackgroundAt = at;
    if (i === 0 || hasWaited) return;
    const gap = at - starts[i - 1].at;
    assert.ok(gap >= 4000, `${path} left ${gap} ms after ${starts[i - 1].path}`);
    const inLastMinute = starts.slice(0, i).filter((start) => at - start.at < MINUTE).length;
    assert.ok(inLastMinute < 15, `${path} left after ${inLastMinute} requests within a minute`);
  });
}

test('background requests leave 4 seconds after any other request', async () => {
  const starts = await record(
    () => Promise.all([fetchAll('visitor', 1), runInBackground(() => fetchAll('background', 6))]),
    { lateTicks: [40] }
  );
  assert.equal(starts.length, 7);
  assertBackgroundPace(starts);
});

test('a visitor does not wait for the time of a background request', async () => {
  let arrivedAt = 0;
  const starts = await record(async () => {
    const background = runInBackground(() => fetchAll('background', 4));
    await pause(100);
    const visitors = fetchAll('visitor', 1);
    await visitors;
    await pause(300); // The next background request is waiting for its time
    arrivedAt = Date.now();
    await Promise.all([background, jolpicaFetch('/visitor/late')]);
  });
  assert.deepEqual(starts.slice(0, 2).map(({ path }) => path), ['/background/0', '/visitor/0']);
  assert.ok(starts[1].at - starts[0].at <= 270, `the visitor left after ${starts[1].at - starts[0].at} ms`);
  const late = starts.find(({ path }) => path === '/visitor/late')!;
  assert.ok(late.at - arrivedAt <= 20, `the visitor waited ${late.at - arrivedAt} ms`);
  assertBackgroundPace(starts);
});

test('visitors in between count for the minute of background requests', async () => {
  const starts = await record(
    async () => {
      const background = runInBackground(() => fetchAll('background', 30));
      for (let i = 0; i < 12; i++) {
        await pause(7000);
        await fetchAll(`visitor/${i}`, 1);
      }
      await background;
    },
    { lateTicks: [900, 2500, 2501, 4000] }
  );
  assert.equal(starts.length, 42);
  assertBackgroundPace(starts);
});

test('after a burst of visitors background work waits for its minute with one timer', async () => {
  let timers = 0;
  const starts = await record(async (sent) => {
    await fetchAll('visitor', 20);
    await pause(45_000);
    const background = runInBackground(() => fetchAll('background', 1));
    const { setTimeout: original } = globalThis;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => (timers++, original(...args))) as typeof setTimeout;
    try {
      while (sent.length < 21) await new Promise((resolve) => setImmediate(resolve));
    } finally {
      globalThis.setTimeout = original;
    }
    await background;
  });
  const visitors = starts.filter(({ path }) => path.startsWith('/visitor'));
  assert.ok(visitors[19].at - visitors[0].at <= 19 * 270, 'visitors keep their pace');
  assertBackgroundPace(starts);
  // Free as soon as only 14 of the visitors are left within the last minute
  const second = starts.at(-1)!;
  assert.equal(second.path, '/background/0');
  const free = visitors[5].at + MINUTE;
  assert.ok(second.at >= free && second.at - free <= 20, `left ${second.at - free} ms after its minute was free`);
  assert.ok(timers <= 3, `${timers} timers`);
});

test('a timer that fires early does not let a request go early', async () => {
  const starts = await record(async () => {
    const { setTimeout: original } = globalThis;
    globalThis.setTimeout = ((run: () => void, ms = 0) => original(run, Math.max(ms - 30, 1))) as typeof setTimeout;
    try {
      await runInBackground(() => fetchAll('background', 17));
    } finally {
      globalThis.setTimeout = original;
    }
  });
  assert.equal(starts.length, 17);
  assertBackgroundPace(starts);
});

test('a clock set back holds up background work for a minute at most', async () => {
  let setBackAt = 0;
  const starts = await record(async () => {
    await fetchAll('visitor', 20);
    setBackAt = Date.now() - 3_600_000;
    mock.timers.setTime(setBackAt);
    await runInBackground(() => fetchAll('background', 2));
  });
  const waited = starts.filter(({ path }) => path.startsWith('/background')).map(({ at }) => at - setBackAt);
  assert.ok(waited[0] <= MINUTE + 20 && waited[1] <= MINUTE + 4040, `left after ${waited.join(' and ')} ms`);
});

test('requests go on when the clock of the computer is set back', async () => {
  let setBackAt = 0;
  const starts = await record(async () => {
    await fetchAll('visitor', 1);
    setBackAt = Date.now() - 3_600_000;
    mock.timers.setTime(setBackAt);
    const requests: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) {
      requests.push(jolpicaFetch(`/late/${i}`));
      await pause(100);
    }
    await Promise.all(requests);
  });
  const first = starts.find(({ path }) => path === '/late/0')!;
  assert.ok(first.at - setBackAt <= 280, `the first request left after ${first.at - setBackAt} ms`);
});

test('repeated requests keep the pace too', async () => {
  let failures = 2;
  const starts = await record(
    async () => {
      const background = runInBackground(() => fetchAll('background', 1));
      // Just before the first repetition, which comes 700 to 900 ms after the failure
      await pause(650);
      await Promise.all([background, fetchAll('visitor', 1)]);
    },
    { answer: (path) => (path.startsWith('/background') && failures-- > 0 ? new Response(null, { status: 500 }) : Response.json({ MRData: {} })) }
  );
  assert.equal(starts.filter(({ path }) => path === '/background/0').length, 3);
  assert.equal(starts.length, 4);
  assertBackgroundPace(starts);
});

// ── Limited wait ─────────────────────────────────────────────────────────────

for (const every of [3500, 60_000 / 16, 3000, 2000]) {
  test(`with a visitor request every ${every} ms every background request still leaves within 20 seconds`, async () => {
    const asked: number[] = [];
    const starts = await record(async () => {
      let isDone = false;
      const visitors = (async () => {
        for (let i = 0; !isDone; i++) {
          void jolpicaFetch(`/visitor/${i}`);
          await pause(every);
        }
      })();
      await pause(60_000);
      await runInBackground(async () => {
        for (let i = 0; i < 6; i++) {
          asked.push(Date.now());
          await jolpicaFetch(`/background/${i}`);
        }
      });
      isDone = true;
      await visitors;
    });
    const background = starts.filter(({ path }) => path.startsWith('/background'));
    assert.equal(background.length, 6);
    background.forEach(({ at }, i) => {
      assert.ok(at - asked[i] <= 20_300, `waited ${at - asked[i]} ms`);
      if (i > 0) assert.ok(at - background[i - 1].at >= 4000, `${at - background[i - 1].at} ms after the last one`);
    });
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i].at - starts[i - 1].at >= 260);
  });
}

test('the limited wait does not let a queue of background requests leave in a row', async () => {
  const starts = await record(async () => {
    const visitors = (async () => {
      for (let i = 0; i < 50; i++) {
        void jolpicaFetch(`/visitor/${i}`);
        await pause(2000);
      }
    })();
    await pause(30_000);
    void runInBackground(() => fetchAll('background', 5)).catch(() => {});
    await visitors;
    await pause(70_000);
  });
  const background = starts.filter(({ path }) => path.startsWith('/background')).map(({ at }) => at);
  assert.ok(background[1] - background[0] >= 19_900, `${background[1] - background[0]} ms`);
});

test('slow answers to background requests leave a place for visitors', async () => {
  const original = globalThis.fetch;
  let askedAt = 0;
  let running = 0;
  let mostRunning = 0;
  const starts = await record(async () => {
    const stubbed = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const answer = await stubbed(input, init);
      if (!String(input).includes('/background')) return answer;
      mostRunning = Math.max(mostRunning, ++running);
      await pause(9000);
      running--;
      return answer;
    }) as typeof fetch;
    const background = runInBackground(() => fetchAll('background', 4));
    await pause(4500);
    askedAt = Date.now();
    await jolpicaFetch('/visitor');
    await background;
  });
  globalThis.fetch = original;
  assert.equal(mostRunning, 1);
  assert.ok(starts.find(({ path }) => path === '/visitor')!.at - askedAt <= 20);
});
