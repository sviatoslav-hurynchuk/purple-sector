import type { ConstructorStanding, DriverStanding, Race, RaceResult, RaceResultEntry } from '@/types/f1';

interface SeasonRecapInput {
  races: Race[];
  driverStandings: DriverStanding[];
  constructorStandings: ConstructorStanding[];
  /** Detail of the last race, with results if they are published. */
  finale: RaceResult | Race | null;
}

export interface SeasonRecap {
  champion: DriverStanding;
  runnerUp?: DriverStanding;
  /** Points between the champion and the runner-up. */
  margin: number;
  constructorChampion?: ConstructorStanding;
  /** The two best drivers who ended the season in the champion team. */
  constructorDrivers: DriverStanding[];
  raceCount: number;
  finale: Race;
  finaleWinner?: RaceResultEntry;
}

/** Every race has one winner, so the wins add up to the race count only once the last race is included. */
function coversAllRaces(standings: { wins: string }[], raceCount: number): boolean {
  return raceCount > 0 && standings.reduce((total, { wins }) => total + Number(wins), 0) === raceCount;
}

/**
 * Sums up a season, or returns null until the standings include its last race.
 * The leader of complete standings is the champion, so the backend clinch flag is not needed:
 * it appears before the season ends and is missing after a failed request.
 */
export function buildSeasonRecap({
  races,
  driverStandings,
  constructorStandings,
  finale,
}: SeasonRecapInput): SeasonRecap | null {
  const lastRace = races.at(-1);
  if (!lastRace || !coversAllRaces(driverStandings, races.length)) return null;

  const [champion, runnerUp] = driverStandings;
  const constructorChampion = coversAllRaces(constructorStandings, races.length) ? constructorStandings[0] : undefined;
  const constructorDrivers = constructorChampion
    ? driverStandings
        .filter(({ Constructors }) => Constructors.at(-1)?.constructorId === constructorChampion.Constructor.constructorId)
        .slice(0, 2)
    : [];
  const results = finale && 'Results' in finale ? finale.Results : undefined;

  return {
    champion,
    runnerUp,
    margin: parseFloat(champion.points) - parseFloat(runnerUp?.points ?? '0'),
    constructorChampion,
    constructorDrivers,
    raceCount: races.length,
    finale: lastRace,
    finaleWinner: results?.find((result) => result.position === '1'),
  };
}
