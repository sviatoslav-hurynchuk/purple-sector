import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { cache } from '../src/services/cache';
import { endedSessions, isDue } from '../src/services/refresh/sessions';
import { contentHash, loadState, saveState, type RefreshState } from '../src/services/refresh/state';
import type { Race } from '../src/types/f1';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);

function race(fields: Partial<Race> & { date: string }): Race {
  return {
    season: '2027',
    round: '1',
    url: '',
    raceName: 'Test Grand Prix',
    Circuit: {
      circuitId: 'test',
      url: '',
      circuitName: 'Test',
      Location: { country: '', locality: '', lat: '0', long: '0' },
    },
    ...fields,
  };
}

const sessionsAt = (races: Race[], iso: string) => endedSessions(races, at(iso)).map((s) => s.session);

test('a race ends two hours after its start', () => {
  const races = [race({ date: '2027-03-07', time: '15:00:00Z' })];
  assert.deepEqual(endedSessions(races, at('2027-03-07T16:59:00Z')), []);
  assert.deepEqual(endedSessions(races, at('2027-03-07T17:00:00Z')), [
    { round: '1', session: 'race', endedAt: at('2027-03-07T17:00:00Z') },
  ]);
});

test('qualifying and a sprint end one hour after their start', () => {
  for (const [field, session] of [['Qualifying', 'qualifying'], ['Sprint', 'sprint']] as const) {
    const races = [race({ date: '2027-03-07', time: '15:00:00Z', [field]: { date: '2027-03-06', time: '15:00:00Z' } })];
    assert.deepEqual(sessionsAt(races, '2027-03-06T15:59:00Z'), []);
    assert.deepEqual(sessionsAt(races, '2027-03-06T16:00:00Z'), [session]);
  }
});

test('a sprint is still returned after qualifying ends on the same day, oldest first', () => {
  const races = [
    race({
      date: '2027-03-21',
      time: '15:00:00Z',
      Qualifying: { date: '2027-03-20', time: '15:00:00Z' },
      Sprint: { date: '2027-03-20', time: '11:00:00Z' },
    }),
  ];
  assert.deepEqual(sessionsAt(races, '2027-03-20T16:30:00Z'), ['sprint', 'qualifying']);
});

test('sessions of several rounds come oldest first', () => {
  const races = [
    race({ round: '2', date: '2027-03-14', time: '15:00:00Z' }),
    race({ round: '1', date: '2027-03-09', time: '15:00:00Z' }),
  ];
  assert.deepEqual(endedSessions(races, at('2027-03-15T00:00:00Z')).map((s) => s.round), ['1', '2']);
});

test('a session is dropped more than seven days after its end', () => {
  const races = [race({ date: '2027-03-07', time: '15:00:00Z' })];
  assert.deepEqual(sessionsAt(races, '2027-03-14T17:00:00Z'), ['race']);
  assert.deepEqual(sessionsAt(races, '2027-03-14T17:00:01Z'), []);
});

test('for 12 hours after the end every run is due', () => {
  const ended = at('2027-03-07T17:00:00Z');
  assert.equal(isDue(ended, undefined, ended), true);
  assert.equal(isDue(ended, ended + HOUR, ended + HOUR + 600_000), true);
  assert.equal(isDue(ended, ended + 12 * HOUR - 600_000, ended + 12 * HOUR), true);
});

test('checks on every run stop right after 12 hours', () => {
  const ended = at('2027-03-07T17:00:00Z');
  const edge = ended + 12 * HOUR;
  assert.equal(isDue(ended, edge, edge), true);
  assert.equal(isDue(ended, edge, edge + 600_000), false);
});

test('after 12 hours a session is due once a day', () => {
  const ended = at('2027-03-07T17:00:00Z');
  const now = ended + 13 * HOUR;
  assert.equal(isDue(ended, now - 23 * HOUR, now), false);
  assert.equal(isDue(ended, now - 24 * HOUR, now), true);
  assert.equal(isDue(ended, undefined, now), true);
});

test('nothing is due before the end or after seven days', () => {
  const ended = at('2027-03-07T17:00:00Z');
  assert.equal(isDue(ended, undefined, ended - 1), false);
  assert.equal(isDue(ended, undefined, ended + 7 * DAY + 1), false);
});

test('a session without a time ends at the end of its day in UTC', () => {
  const races = [race({ date: '2027-03-07', Qualifying: { date: '2027-03-06' } })];
  assert.deepEqual(sessionsAt(races, '2027-03-06T23:59:59Z'), []);
  assert.deepEqual(sessionsAt(races, '2027-03-07T00:00:00Z'), ['qualifying']);
  assert.deepEqual(sessionsAt(races, '2027-03-07T23:59:59Z'), ['qualifying']);
  assert.deepEqual(sessionsAt(races, '2027-03-08T00:00:00Z'), ['qualifying', 'race']);
});

test('a moved or cancelled race is not checked on its old date', () => {
  const moved = [race({ date: '2027-03-14', time: '15:00:00Z' })];
  assert.deepEqual(endedSessions(moved, at('2027-03-07T18:00:00Z')), []);
  assert.deepEqual(sessionsAt(moved, '2027-03-14T17:00:00Z'), ['race']);
  assert.deepEqual(endedSessions([], at('2027-03-07T18:00:00Z')), []);
});

test('practice and sprint qualifying never appear', () => {
  const session = { date: '2027-03-05', time: '10:00:00Z' };
  const races = [
    race({
      date: '2027-03-07',
      time: '15:00:00Z',
      FirstPractice: session,
      SecondPractice: session,
      ThirdPractice: session,
      SprintQualifying: session,
      SprintShootout: session,
    }),
  ];
  assert.deepEqual(endedSessions(races, at('2027-03-06T12:00:00Z')), []);
});

test('a session with unreadable dates is skipped without affecting the others', () => {
  const races = [
    race({
      date: 'TBC',
      time: '15:00:00Z',
      Qualifying: { date: '2027-03-06', time: 'TBC' },
      Sprint: { date: '2027-03-06', time: '11:00:00Z' },
    }),
    race({ round: '2', date: '' }),
  ];
  assert.deepEqual(sessionsAt(races, '2027-03-07T12:00:00Z'), ['sprint']);
});

test('the content hash ignores the order of object keys', () => {
  assert.equal(
    contentHash({ a: 1, b: { c: 2, d: [{ e: 3, f: 4 }] } }),
    contentHash({ b: { d: [{ f: 4, e: 3 }], c: 2 }, a: 1 })
  );
});

test('the content hash changes with a value or with the order of an array', () => {
  const original = contentHash({ results: [{ positionText: '1' }, { positionText: '2' }] });
  assert.notEqual(contentHash({ results: [{ positionText: '1' }, { positionText: 'D' }] }), original);
  assert.notEqual(contentHash({ results: [{ positionText: '2' }, { positionText: '1' }] }), original);
  assert.notEqual(contentHash(null), contentHash(undefined));
});

test('the state is empty for an empty cache', async () => {
  await cache.flush();
  assert.deepEqual(await loadState(), { sessions: {}, details: {} });
});

test('the saved state is kept for 30 days', async () => {
  mock.timers.enable({ apis: ['Date'], now: at('2027-03-07T17:00:00Z') });
  try {
    await cache.flush();
    const state: RefreshState = {
      standings: 'abc',
      sessions: { '2027:1:race': { hash: 'def', checkedAt: Date.now() } },
      details: {},
    };
    await saveState(state);
    assert.deepEqual(await cache.get('f1:refresh:state:v1'), state);
    mock.timers.tick(30 * DAY);
    assert.deepEqual(await loadState(), state);
    mock.timers.tick(1000);
    assert.deepEqual(await loadState(), { sessions: {}, details: {} });
  } finally {
    mock.timers.reset();
  }
});
