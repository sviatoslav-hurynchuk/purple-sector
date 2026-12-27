import type { Metadata } from 'next';
import {
  getSeasonReliability,
  getConstructorMultiSeasonReliability,
} from '@/lib/api';
import { getMaxYear } from '@/lib/utils';
import { resolveResultsSeason } from '@/lib/season';
import { ReliabilityContent } from '@/components/f1/reliability/reliability-content';

export const metadata: Metadata = {
  title: 'Reliability & Attrition Hub',
  description:
    'Formula 1 car reliability, completion rates, DNF mechanical failures, and round-by-round attrition matrix across all constructors and drivers.',
};

export const revalidate = 900;

interface ReliabilityPageProps {
  searchParams: Promise<{ season?: string; team?: string; from?: string }>;
}

export default async function ReliabilityPage({
  searchParams,
}: ReliabilityPageProps) {
  const FIRST_SEASON = 1950;
  const maxYear = getMaxYear();
  const allYears = Array.from(
    { length: maxYear - FIRST_SEASON + 1 },
    (_, i) => maxYear - i
  );

  const resolvedParams = await searchParams;
  const isBeforeFirstSeason = parseInt(resolvedParams.season ?? '', 10) < FIRST_SEASON;
  const validYear = await resolveResultsSeason(isBeforeFirstSeason ? undefined : resolvedParams.season);

  const [data, teamData] = await Promise.all([
    getSeasonReliability(validYear),
    resolvedParams.team
      ? getConstructorMultiSeasonReliability(resolvedParams.team, validYear)
      : Promise.resolve(null),
  ]);

  return (
    <ReliabilityContent
      data={data}
      teamData={teamData}
      selectedTeamId={resolvedParams.team}
      season={validYear}
      allYears={allYears}
      from={resolvedParams.from}
    />
  );
}
