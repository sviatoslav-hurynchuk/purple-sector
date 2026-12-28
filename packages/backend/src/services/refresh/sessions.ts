import type { F1Session, Race } from '../../types/f1';

export type ResultSession = 'qualifying' | 'sprint' | 'race';

export interface EndedSession {
  round: string;
  session: ResultSession;
  endedAt: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const DURATION: Record<ResultSession, number> = {
  qualifying: 60 * MINUTE,
  sprint: 60 * MINUTE,
  race: 120 * MINUTE,
};

/** Results appear and get corrected mostly in the first hours, so later checks are rare. */
const EVERY_RUN_FOR = 12 * HOUR;
const CHECK_FOR = 7 * DAY;

/** Returns null for dates that cannot be parsed, so that such a session is never checked. */
function endOf(session: ResultSession, { date, time }: F1Session): number | null {
  // Without a start time only the day is known, so wait until it is over.
  const endedAt = time ? Date.parse(`${date}T${time}`) + DURATION[session] : Date.parse(`${date}T00:00:00Z`) + DAY;
  return Number.isNaN(endedAt) ? null : endedAt;
}

/** Sessions with results that ended at most seven days ago, oldest first. */
export function endedSessions(races: Race[], now: number): EndedSession[] {
  const ended: EndedSession[] = [];
  for (const race of races) {
    const sessions: [ResultSession, F1Session | undefined][] = [
      ['qualifying', race.Qualifying],
      ['sprint', race.Sprint],
      ['race', race],
    ];
    for (const [session, schedule] of sessions) {
      const endedAt = schedule ? endOf(session, schedule) : null;
      if (endedAt !== null && endedAt <= now && now - endedAt <= CHECK_FOR) {
        ended.push({ round: race.round, session, endedAt });
      }
    }
  }
  return ended.sort((a, b) => a.endedAt - b.endedAt);
}

export function isDue(endedAt: number, lastCheckedAt: number | undefined, now: number): boolean {
  const age = now - endedAt;
  if (age < 0 || age > CHECK_FOR) return false;
  return age <= EVERY_RUN_FOR || lastCheckedAt === undefined || now - lastCheckedAt >= DAY;
}
