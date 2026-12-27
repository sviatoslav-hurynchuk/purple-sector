import { describe, expect, it } from 'vitest';
import { getWhiteTeamLogoUrl } from '@/lib/driver-photos';

describe('getWhiteTeamLogoUrl', () => {
  it('uses the media slug of the team, not its constructor id', () => {
    expect(getWhiteTeamLogoUrl('red_bull')).toMatch(/\/2026\/redbullracing\/2026redbullracinglogowhite\.svg$/);
  });

  it('returns null for a team without a published white logo', () => {
    expect(getWhiteTeamLogoUrl('renault')).toBeNull();
    expect(getWhiteTeamLogoUrl('unknown_team')).toBeNull();
  });
});
