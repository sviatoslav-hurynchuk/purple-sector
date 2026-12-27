import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import express from 'express';
import openF1Router from '../src/routes/openf1';

const RADIO = 'https://livetiming.formula1.com/static/2024/2024-03-24_Australian_Grand_Prix/2024-03-24_Race/TeamRadio';
const STT = 'https://api.groq.com/openai/v1/audio/transcriptions';

const realFetch = globalThis.fetch;
const server = express().use(openF1Router).listen(0, '127.0.0.1');
let base: string;
let upstreamCalls: string[];
let answer: (url: string) => Response;

const callsTo = (prefix: string) => upstreamCalls.filter((url) => url.startsWith(prefix));
const audio = () => new Response('mp3', { headers: { 'content-type': 'audio/mpeg' } });
const spoken = (text: string) => Response.json({ text });
const transcript = async (url: string) => {
  const res = await realFetch(`${base}/radio/transcript?url=${encodeURIComponent(url)}`);
  return ((await res.json()) as { transcript: string | null }).transcript;
};
const proxy = (url: string) => realFetch(`${base}/audio-proxy?url=${encodeURIComponent(url)}`);

before(async () => {
  if (!server.listening) await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.GROQ_API_KEY = 'test-key';
});
beforeEach(() => {
  upstreamCalls = [];
  answer = (url) => (url === STT ? spoken('Box, box') : audio());
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    upstreamCalls.push(String(input));
    return answer(String(input));
  }) as typeof fetch;
});
afterEach(() => mock.timers.reset());
after(() => {
  globalThis.fetch = realFetch;
  server.closeAllConnections();
  server.close();
});

test('an audio download that breaks midway does not take the server down', async () => {
  answer = () => {
    let sent = false;
    const body = new ReadableStream({
      pull(controller) {
        if (sent) controller.error(new Error('connection reset'));
        else controller.enqueue(new Uint8Array(1024));
        sent = true;
      },
    });
    return new Response(body, { headers: { 'content-type': 'audio/mpeg' } });
  };
  await assert.rejects(async () => (await proxy(`${RADIO}/BREAKS_1.mp3`)).arrayBuffer());

  answer = audio;
  assert.equal(await (await proxy(`${RADIO}/WORKS_1.mp3`)).text(), 'mp3');
});

test('the audio proxy reports an upstream failure as 502', async () => {
  answer = () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/' } });
  assert.equal((await proxy(`${RADIO}/MOVED_1.mp3`)).status, 502);
});

test('serves clips whose Grand Prix name has accents', async () => {
  const url = 'https://livetiming.formula1.com/static/2023/2023-11-05_São_Paulo_Grand_Prix/2023-11-05_Race/TeamRadio/A_1.mp3';
  assert.equal((await proxy(url)).status, 200);
  assert.equal(await transcript(url), 'Box, box');
});

test('one clip is transcribed once, whatever is added to its address', async () => {
  for (const suffix of ['', '?x=1', '?x=2', '#a']) {
    assert.equal(await transcript(`${RADIO}/ONCE_1.mp3${suffix}`), 'Box, box');
  }
  assert.equal(await transcript(`${RADIO}/%4FNCE_1.mp3`), 'Box, box');
  assert.equal(callsTo(STT).length, 1);
});

test('only team radio clips are fetched', async () => {
  const others = [
    'https://www.formula1.com/en/video.mp3',
    'https://livetiming.formula1.com/static/2024/SessionInfo.json',
    `${RADIO}/../../../other.mp3`,
    `${RADIO}/%2e%2e%2fother.mp3`,
    `${RADIO}/BAD_%E0%A4%A.mp3`,
    'https://livetiming.formula1.com/static/x/..%2f..%2fother/TeamRadio/A_1.mp3',
    `http${RADIO.slice(5)}/A_1.mp3`,
    'https://livetiming.formula1.com.evil.example/static/x/TeamRadio/A_1.mp3',
    'https://livetiming.formula1.com:8443/static/x/TeamRadio/A_1.mp3',
  ];
  for (const url of others) {
    assert.equal(await transcript(url), null, url);
    assert.equal((await proxy(url)).status, 403, url);
  }
  assert.deepEqual(upstreamCalls, []);
});

test('stops asking for transcripts until the speech service limit resets', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  answer = (url) => (url === STT ? new Response(null, { status: 429, headers: { 'retry-after': '60' } }) : audio());
  assert.equal(await transcript(`${RADIO}/LIMIT_1.mp3`), null);
  assert.equal(await transcript(`${RADIO}/LIMIT_2.mp3`), null);
  assert.equal(callsTo(STT).length, 1);

  answer = (url) => (url === STT ? spoken('Copy') : audio());
  mock.timers.tick(61_000);
  assert.equal(await transcript(`${RADIO}/LIMIT_2.mp3`), 'Copy');
});
