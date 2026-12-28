import type { RaceResult, SeasonLists } from '../jolpica';
import { SESSION_RESULTS, sessionKey } from './sessions';
import { contentHash } from './state';

/** Jolpica's own cache is 10 minutes old at most. A list that differs for longer will not agree with another try. */
const MAX_TRIES = 3;

/** Not a failure of the stage: the lists have an address of their own and are only behind. */
export class SeasonListsBehindError extends Error {
  constructor(sessions: string[]) {
    super(`The season lists do not agree with ${sessions.join(', ')} yet.`);
    this.name = 'SeasonListsBehindError';
  }
}

type Entry = NonNullable<RaceResult['Results']>[number] & NonNullable<RaceResult['QualifyingResults']>[number];

/**
 * Only what head-to-head and reliability read, in a form without the order. The two addresses may differ in anything
 * else. A new field that these services read has to be added here.
 */
function usedContent(entries: RaceResult['Results'] | RaceResult['QualifyingResults']): string {
  const used = ((entries ?? []) as Partial<Entry>[]).map((entry) =>
    JSON.stringify([
      entry.Driver?.driverId,
      entry.Constructor?.constructorId,
      Number(entry.position),
      entry.positionText ?? '',
      Number(entry.points ?? 0),
      Number(entry.laps ?? 0),
      entry.status?.trim() ?? '',
      entry.FastestLap?.rank === '1',
      entry.Q1 || '',
      entry.Q2 || '',
      entry.Q3 || '',
    ])
  );
  return contentHash(used.sort());
}

/** Tries by session and content, so that a later correction gets tries of its own. Kept when they are used up. */
const triesFor = new Map<string, number>();

/**
 * Throws while the season lists differ from the races just loaded, because head-to-head and reliability would then
 * keep old results although the hashes say that everything is done. Which side is older is not known. It does not
 * matter, because the next run loads both again. After three tries the lists are used as they are.
 */
export function checkSeasonLists(lists: SeasonLists, races: RaceResult[]): void {
  const behind: string[] = [];
  let canTryAgain = false;
  for (const race of races) {
    for (const [session, list] of [['race', lists.results], ['qualifying', lists.qualifying]] as const) {
      const { field } = SESSION_RESULTS[session];
      if (!race[field]?.length) continue;
      const loaded = usedContent(race[field]);
      const name = sessionKey(race.season, race.round, session);
      const key = `${name}:${loaded}`;
      // A race can be split between two pages of the list
      const listed = list
        .filter(({ round }) => Number(round) === Number(race.round))
        .flatMap((entry): unknown[] => entry[field] ?? []);
      if (usedContent(listed as RaceResult['Results']) === loaded) {
        triesFor.delete(key);
        continue;
      }
      behind.push(name);
      const tries = (triesFor.get(key) ?? 0) + 1;
      triesFor.set(key, tries);
      if (tries <= MAX_TRIES) canTryAgain = true;
    }
  }
  if (canTryAgain) throw new SeasonListsBehindError(behind);
  if (behind.length > 0) console.warn(`[Refresh] Goes on although the season lists do not agree with ${behind.join(', ')}.`);
}
