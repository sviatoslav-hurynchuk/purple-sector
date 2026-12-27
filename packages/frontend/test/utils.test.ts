import { expect, test } from 'vitest';
import { parseRound, parseYear } from '@/lib/utils';

// Next.js passes a repeated query parameter, such as ?season=2024&season=2025, as an array.
test('uses the first value of a repeated query parameter', () => {
  expect(parseYear(['2024', '2025'])).toBe(2024);
  expect(parseRound(['3', '4'])).toBe(3);
});

test('treats an empty list of values as a missing parameter', () => {
  expect(parseRound([])).toBeNull();
});

test('a season before the first championship becomes 1950', () => {
  expect(parseYear('1949')).toBe(1950);
  expect(parseYear('1950')).toBe(1950);
});
