import { SeasonRecapCard } from '@/components/f1/season-recap-card';
import { getConstructorStandings, getDriverStandings, getRaceDetail, getRaceSchedule } from '@/lib/api';
import { resolveResultsSeason } from '@/lib/season';
import { buildSeasonRecap } from '@/lib/season-recap';
import type { ConstructorStanding, DriverStanding, Race } from '@/types/f1';

export async function SeasonRecapSection() {
  const season = await resolveResultsSeason();
  const [races, driverStandings, constructorStandings] = await Promise.all([
    getRaceSchedule(season).catch(() => [] as Race[]),
    getDriverStandings(season).catch(() => [] as DriverStanding[]),
    getConstructorStandings(season).catch(() => [] as ConstructorStanding[]),
  ]);

  const lastRound = races.at(-1)?.round;
  const finale = lastRound ? await getRaceDetail(season, Number(lastRound)) : null;
  const recap = buildSeasonRecap({ races, driverStandings, constructorStandings, finale });

  return recap && <SeasonRecapCard season={season} recap={recap} />;
}
