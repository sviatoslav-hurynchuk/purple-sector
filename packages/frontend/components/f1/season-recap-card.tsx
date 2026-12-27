import type { ReactNode } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { Trophy } from 'lucide-react';
import { CountryFlag } from '@/components/f1/country-flag';
import { DriverImage } from '@/components/f1/driver-image';
import { TeamLogo } from '@/components/f1/team-logo';
import { getDriverPhotoUrl, getWhiteTeamLogoUrl } from '@/lib/driver-photos';
import type { SeasonRecap } from '@/lib/season-recap';
import { getTeamTheme } from '@/lib/team-colors';
import type { DriverStanding } from '@/types/f1';

interface SeasonRecapCardProps {
  season: number;
  recap: SeasonRecap;
}

/** Off-season hero of the dashboard, shown in place of the next race. */
export function SeasonRecapCard({ season, recap }: SeasonRecapCardProps) {
  const { champion, runnerUp, margin, constructorChampion, constructorDrivers, raceCount, finale, finaleWinner } = recap;
  const { Driver: driver } = champion;
  const theme = getTeamTheme(champion.Constructors.at(-1)?.constructorId);
  const constructor = constructorChampion?.Constructor;
  const constructorLogoUrl = constructor && getWhiteTeamLogoUrl(constructor.constructorId);

  return (
    <section className="rounded-3xl border border-white/10 bg-zinc-950 overflow-hidden shadow-2xl relative">
      <div className="h-[3px] w-full" style={{ backgroundColor: theme.primary }} />

      <div className={`grid ${constructor ? 'lg:grid-cols-2' : ''}`}>
        <RecapPanel color={theme.primary}>
          <div className="relative z-10 space-y-3 min-w-0">
            <TitleLabel>{season} World Champion</TitleLabel>
            <h2>
              <Link href={`/drivers/${driver.driverId}`} className="group block">
                <span className="flex items-center gap-2.5 text-base sm:text-xl text-zinc-300">
                  {driver.givenName}
                  <CountryFlag countryName={driver.nationality} className="w-6 h-4 rounded-xs shrink-0" />
                </span>
                <span className="block text-2xl min-[400px]:text-3xl sm:text-5xl lg:text-4xl xl:text-[3.5rem] font-black uppercase tracking-tight leading-none text-white group-hover:text-zinc-300 transition-colors">
                  {driver.familyName}
                </span>
              </Link>
            </h2>
          </div>
          <DriverPortrait standing={champion} season={season} facing="left" className="w-32 sm:w-44 xl:w-48" />
        </RecapPanel>

        {constructor && (
          <RecapPanel
            color={getTeamTheme(constructor.constructorId).primary}
            className="border-t lg:border-t-0 lg:border-l border-white/10"
          >
            <div className="relative z-10 flex flex-col items-center gap-1 min-w-0">
              <TitleLabel>{season} World Constructors&apos; Champion</TitleLabel>
              {constructorLogoUrl ? (
                <Image
                  src={constructorLogoUrl}
                  alt={constructor.name}
                  width={96}
                  height={96}
                  loading="eager"
                  className="size-28 sm:size-40"
                  unoptimized
                />
              ) : (
                <TeamLogo constructorId={constructor.constructorId} size={96} />
              )}
            </div>
            <div className="flex self-stretch shrink-0">
              {constructorDrivers.map((standing, index) => (
                <DriverPortrait
                  key={standing.Driver.driverId}
                  standing={standing}
                  season={season}
                  facing={index === 0 ? 'right' : 'left'}
                  className={`w-24 sm:w-40 xl:w-36 ${index === 0 ? '' : '-ml-6 sm:-ml-12 xl:-ml-14'}`}
                  labelled
                />
              ))}
            </div>
          </RecapPanel>
        )}
      </div>

      <dl className="border-t border-l border-white/10 bg-zinc-950/80 grid grid-cols-2 lg:grid-cols-4">
        <RecapCell label="Points" value={champion.points}>
          {runnerUp && `+${margin} over ${runnerUp.Driver.familyName}`}
        </RecapCell>
        <RecapCell label="Wins" value={champion.wins}>
          {`from ${raceCount} races`}
        </RecapCell>
        {constructorChampion && (
          <RecapCell
            label="Constructors"
            value={constructorChampion.Constructor.name}
            href={`/constructors/${constructorChampion.Constructor.constructorId}`}
          >
            {`${constructorChampion.points} points`}
          </RecapCell>
        )}
        {finaleWinner && (
          <RecapCell
            label="Final race"
            value={finaleWinner.Driver.familyName}
            href={`/calendar/${finale.round}?season=${season}`}
          >
            {`won the ${finale.raceName}`}
          </RecapCell>
        )}
      </dl>
    </section>
  );
}

interface RecapPanelProps {
  color: string;
  className?: string;
  children: ReactNode;
}

/** One title of the season: text on the left, portraits cut off by the bottom edge on the right. */
function RecapPanel({ color, className = '', children }: RecapPanelProps) {
  return (
    <div
      className={`relative overflow-hidden h-52 sm:h-60 px-4 sm:px-6 flex items-center justify-between lg:justify-around gap-2 ${className}`}
    >
      <div
        className="absolute inset-0 opacity-30 pointer-events-none"
        style={{ background: `radial-gradient(ellipse 60% 110% at 75% 35%, ${color}, transparent)` }}
      />
      {children}
      <div className="absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-zinc-950/80 to-transparent pointer-events-none" />
    </div>
  );
}

interface DriverPortraitProps {
  standing: DriverStanding;
  season: number;
  facing: 'left' | 'right';
  className: string;
  /** Set when the driver is not named in the text next to the portrait. */
  labelled?: boolean;
}

function DriverPortrait({ standing, season, facing, className, labelled = false }: DriverPortraitProps) {
  const { driverId, givenName, familyName } = standing.Driver;
  // The CDN names a photo by the side the driver stands on, so the "right" one looks left.
  const orientation = facing === 'left' ? 'right' : 'left';

  return (
    <div className={`relative self-stretch shrink-0 pointer-events-none select-none ${className}`}>
      <DriverImage
        src={getDriverPhotoUrl(
          driverId,
          givenName,
          familyName,
          String(season),
          standing.Constructors.at(-1)?.constructorId,
          orientation
        )}
        alt={labelled ? `${givenName} ${familyName}` : ''}
        width={700}
        height={2012}
        className="absolute top-4 left-0 w-full h-auto max-w-none drop-shadow-2xl"
        showSkeleton={false}
        priority
        unoptimized
      />
    </div>
  );
}

function TitleLabel({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-2 text-xs sm:text-sm font-mono font-bold uppercase tracking-wider text-amber-300">
      <Trophy className="size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

interface RecapCellProps {
  label: string;
  value: string;
  href?: string;
  children?: ReactNode;
}

function RecapCell({ label, value, href, children }: RecapCellProps) {
  return (
    <div className="relative border-b border-r border-white/10 bg-zinc-900/20 hover:bg-zinc-900/40 focus-within:bg-zinc-900/40 transition-colors p-3 sm:p-4 min-w-0">
      <dt className="text-xs font-mono font-bold text-zinc-300 uppercase tracking-wider">{label}</dt>
      <dd className="mt-1">
        <span className="block text-xl sm:text-2xl font-black font-mono text-white truncate">
          {href ? (
            <Link href={href} className="after:absolute after:inset-0">
              {value}
            </Link>
          ) : (
            value
          )}
        </span>
        <span className="block text-xs font-mono text-zinc-400">{children}</span>
      </dd>
    </div>
  );
}
