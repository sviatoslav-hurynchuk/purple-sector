import type { Metadata } from 'next';
import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { notFound } from 'next/navigation';
import { getDriverProfile, isBackendReachable } from '@/lib/api';
import { DriverProfileContent } from '@/components/f1/sections/driver-profile-content';

export const revalidate = 300;

export async function generateStaticParams() {
  if (!(await isBackendReachable())) {
    return [];
  }

  return [
    { driverId: 'max_verstappen' },
    { driverId: 'norris' },
    { driverId: 'leclerc' },
    { driverId: 'piastri' },
    { driverId: 'sainz' },
    { driverId: 'hamilton' },
    { driverId: 'russell' },
    { driverId: 'perez' },
    { driverId: 'alonso' },
    { driverId: 'stroll' },
    { driverId: 'gasly' },
    { driverId: 'ocon' },
    { driverId: 'albon' },
    { driverId: 'colapinto' },
    { driverId: 'bearman' },
    { driverId: 'hulkenberg' },
    { driverId: 'bortoleto' },
    { driverId: 'lawson' },
    { driverId: 'hadjar' },
    { driverId: 'antonelli' },
    { driverId: 'arvid_lindblad' },
    { driverId: 'bottas' },
  ];
}

interface DriverPageProps {
  params: Promise<{ driverId: string }>;
}

export async function generateMetadata({ params }: DriverPageProps): Promise<Metadata> {
  const { driverId } = await params;
  const profile = await getDriverProfile(driverId).catch(() => null);

  if (!profile) {
    return {
      title: 'Driver Profile | Purple Sector',
    };
  }

  const name = `${profile.driver.givenName} ${profile.driver.familyName}`;
  return {
    title: `${name} — Career Stats & Profile | Purple Sector`,
    description: `View ${name}'s Formula 1 career statistics, wins, podiums, poles, championships, and team history.`,
  };
}

export default async function DriverProfilePage({ params }: DriverPageProps) {
  const { driverId } = await params;
  const profile = await getDriverProfile(driverId).catch((err: unknown) => {
    // At run time an error keeps the last good page. A build has none, and one driver must not fail it.
    if (process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD) return null;
    throw err;
  });

  if (!profile) {
    notFound();
  }

  return <DriverProfileContent profile={profile} />;
}
