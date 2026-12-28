import type { stubFetch } from './helpers';

type Routes = Parameters<typeof stubFetch>[0];

export const total = (count: number) => ({ MRData: { total: String(count), RaceTable: { Races: [] } } });
export const drivers = (...ids: string[]) => ({
  MRData: { DriverTable: { Drivers: ids.map((driverId) => ({ driverId, givenName: driverId, familyName: driverId })) } },
});
export const teams = (...ids: string[]) => ({
  MRData: { ConstructorTable: { Constructors: ids.map((constructorId) => ({ constructorId, name: constructorId })) } },
});
export const standings = (field: 'DriverStandings' | 'ConstructorStandings', ...ids: string[]) => ({
  MRData: {
    StandingsTable: {
      StandingsLists: [
        {
          round: '5',
          [field]: ids.map((id, i) => ({
            position: String(i + 1),
            points: String(90 - i * 10),
            wins: '1',
            ...(field === 'DriverStandings'
              ? { Driver: { driverId: id, givenName: id, familyName: id }, Constructors: [] }
              : { Constructor: { constructorId: id, name: id } }),
          })),
        },
      ],
    },
  },
});
export const schedule = {
  MRData: {
    RaceTable: {
      Races: Array.from({ length: 10 }, (_, i) => ({ season: '2026', round: String(i + 1), date: `2026-07-${10 + i}` })),
    },
  },
};

export const SEASON_ROUTES: Routes = [
  [/formula1\.com/, 404],
  [/2026\/driverStandings/, standings('DriverStandings', 'antonelli', 'russell')],
  [/2026\/constructorStandings/, standings('ConstructorStandings', 'mercedes', 'ferrari')],
  [/2026\.json/, schedule],
];

export const ANTONELLI_ROUTES: Routes = [
  [/drivers\/antonelli\.json/, drivers('antonelli')],
  [/drivers\/antonelli\/seasons/, { MRData: { SeasonTable: { Seasons: ['2024', '2025', '2026'].map((season) => ({ season })) } } }],
  [/\d{4}\/drivers\/antonelli\/driverStandings/, standings('DriverStandings', 'antonelli')],
  [/drivers\/antonelli\/(results\/\d|grid\/1\/results|races)\.json/, total(3)],
  ...SEASON_ROUTES,
];

export const FERRARI_ROUTES: Routes = [
  [/constructors\/ferrari\.json/, teams('ferrari')],
  [/constructors\/ferrari\/drivers/, drivers('hamilton', 'leclerc')],
  [/constructors\/ferrari\/seasons/, total(77)],
  [/constructors\/ferrari\/(races|results\/\d)\.json/, total(10)],
  ...SEASON_ROUTES,
];
