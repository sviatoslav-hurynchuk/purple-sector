import { allParts } from '../background';
import { getCurrentSeason } from './client';
import { CONSTRUCTOR_REGISTRY, getSeasonConstructors, normalizeConstructorId } from './constructors';
import { DRIVER_2026_REGISTRY, getSeasonDrivers, normalizeDriverId } from './drivers';
import { getConstructorStandings, getDriverStandings } from './standings';

/**
 * The drivers and teams of the current season: Jolpica's lists and standings plus the code registry,
 * which covers the weeks before Jolpica has any. A failed request throws, because it would turn a
 * current profile into a past one.
 */
export async function currentProfiles(): Promise<{ drivers: string[]; teams: string[] }> {
  const season = getCurrentSeason();
  const [drivers, teams, driverStandings, teamStandings] = await allParts([
    getSeasonDrivers(season),
    getSeasonConstructors(season),
    getDriverStandings(season),
    getConstructorStandings(season),
  ]);
  const driverIds = [
    ...drivers.map((d) => d.driverId),
    ...driverStandings.map((s) => s.Driver.driverId),
    ...Object.keys(DRIVER_2026_REGISTRY),
  ];
  // Most of the team registry is historical: only teams with current drivers count
  const teamIds = [
    ...teams.map((t) => t.constructorId),
    ...teamStandings.map((s) => s.Constructor.constructorId),
    ...Object.entries(CONSTRUCTOR_REGISTRY)
      .filter(([, meta]) => meta.currentDrivers.length > 0)
      .map(([id]) => id),
  ];
  return {
    drivers: [...new Set(driverIds.map(normalizeDriverId))],
    teams: [...new Set(teamIds.map(normalizeConstructorId))],
  };
}
