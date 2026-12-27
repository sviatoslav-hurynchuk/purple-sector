import { getRaceSchedule } from '@/lib/api';
import { resolveCalendarSeason } from '@/lib/season';
import { CalendarCockpit } from '@/components/f1/calendar/calendar-cockpit';

interface CalendarRaceListProps {
  searchParams: Promise<{ season?: string }>;
  allYears: number[];
}

export async function CalendarRaceList({ searchParams, allYears }: CalendarRaceListProps) {
  const { season } = await searchParams;
  const year = await resolveCalendarSeason(season);
  const races = await getRaceSchedule(year);

  return <CalendarCockpit races={races} year={year} allYears={allYears} />;
}
