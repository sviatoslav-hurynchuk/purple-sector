import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { isRaceWeekend, registerRaceCalendar, clearRaceCalendars } from '../src/utils/season';
import type { Race } from '../src/types/f1';

function race(overrides: Partial<Race>): Race {
  return {
    season: '2026',
    round: '1',
    url: '',
    raceName: 'Test Grand Prix',
    Circuit: {} as Race['Circuit'],
    date: '2026-12-06',
    ...overrides,
  };
}

const abuDhabi = race({
  round: '23',
  date: '2026-12-06',
  time: '13:00:00Z',
  FirstPractice: { date: '2026-12-04', time: '09:30:00Z' },
});

beforeEach(() => clearRaceCalendars());

test('an off-season Friday is not a race weekend', () => {
  registerRaceCalendar('2026', [abuDhabi]);
  assert.equal(isRaceWeekend(new Date('2026-12-25T12:00:00Z')), false);
});

test('a Sunday between two Grands Prix is not a race weekend', () => {
  const qatar = race({ date: '2026-11-22', time: '16:00:00Z', FirstPractice: { date: '2026-11-20' } });
  registerRaceCalendar('2026', [qatar, abuDhabi]);
  assert.equal(isRaceWeekend(new Date('2026-11-29T14:00:00Z')), false);
});

test('practice day, qualifying day and race day are a race weekend', () => {
  registerRaceCalendar('2026', [abuDhabi]);
  for (const at of ['2026-12-04T09:30:00Z', '2026-12-05T14:00:00Z', '2026-12-06T13:00:00Z']) {
    assert.equal(isRaceWeekend(new Date(at)), true, at);
  }
});

test('a weekend that starts on Thursday counts from Thursday', () => {
  const vegas = race({
    date: '2026-11-22',
    time: '04:00:00Z',
    FirstPractice: { date: '2026-11-19', time: '23:30:00Z' },
  });
  registerRaceCalendar('2026', [vegas]);
  assert.equal(isRaceWeekend(new Date('2026-11-19T23:30:00Z')), true);
});

test('results arriving after midnight UTC still fall in the race weekend', () => {
  const mexico = race({ date: '2026-11-01', time: '20:00:00Z', FirstPractice: { date: '2026-10-30' } });
  registerRaceCalendar('2026', [mexico]);
  assert.equal(isRaceWeekend(new Date('2026-11-02T03:00:00Z')), true);
  assert.equal(isRaceWeekend(new Date('2026-11-02T12:00:00Z')), false);
});

test('a race without session times covers the two days before it and all of race day', () => {
  registerRaceCalendar('2026', [race({ date: '2026-12-06' })]);
  assert.equal(isRaceWeekend(new Date('2026-12-03T23:59:00Z')), false);
  assert.equal(isRaceWeekend(new Date('2026-12-04T00:00:00Z')), true);
  assert.equal(isRaceWeekend(new Date('2026-12-06T23:00:00Z')), true);
});

test('without a known calendar it falls back to Friday-Sunday', () => {
  assert.equal(isRaceWeekend(new Date('2026-12-25T12:00:00Z')), true);
  assert.equal(isRaceWeekend(new Date('2026-12-23T12:00:00Z')), false);
});

test('an empty schedule response is treated as an unknown calendar', () => {
  registerRaceCalendar('2027', []);
  assert.equal(isRaceWeekend(new Date('2027-03-05T12:00:00Z')), true);
});

test('the calendar of one season does not answer for another', () => {
  registerRaceCalendar('2026', [abuDhabi]);
  assert.equal(isRaceWeekend(new Date('2027-03-05T12:00:00Z')), true);
});
