import { getNextRace } from '@/lib/api';
import { NextRaceSectionClient } from '@/components/f1/sections/next-race-section-client';
import { SeasonRecapSection } from '@/components/f1/sections/season-recap-section';

export async function NextRaceSection({ mockParam }: { mockParam?: string } = {}) {
    const initialRace = await getNextRace(mockParam).catch(() => null);

    if (!initialRace) return <SeasonRecapSection />;

    return <NextRaceSectionClient initialRace={initialRace} />;
}
