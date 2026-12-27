/**
 * Multi-season Driver Photo Resolution Engine powered by official Formula 1 CDN & Cloudinary Media Pipeline.
 *
 * Supported Pipelines:
 * 1. Modern WebP (2024, 2025, 2026):
 *    https://media.formula1.com/image/upload/c_lfill,w_700/q_auto/d_common:f1:{season}:fallback:driver:{season}fallbackdriverright.webp/v1740000001/common/f1/{season}/{team}/{code}/{season}{team}{code}right.webp
 *
 * 2. Official F1 2023 Season Cutouts:
 *    https://media.formula1.com/content/dam/fom-website/drivers/2023drivers/{slug}.jpg.transform/2col/image.jpg
 *
 * 3. Official F1 2019–2022 Season Cutouts:
 *    https://media.formula1.com/content/dam/fom-website/drivers/{season}drivers/{slug}.png.transform/2col/image.png
 *
 * 4. Official F1 DAM Cutout Archive (2018 & Historical):
 *    https://media.formula1.com/content/dam/fom-website/drivers/{FOLDER}/{CODE}.png.transform/2col/image.png
 */

import { F1_MEDIA_CDN_URL } from '@/lib/constants/urls';

interface DriverRegistryEntry {
  code: string;
  defaultTeam: string;
  /** Historical team overrides for specific seasons */
  history?: Record<string, string>;
  /** Official DAM cutout path if available for pre-2024 seasons */
  damPath?: string;
  /** Slug used in official FOM season folders (2019-2023) */
  slug?: string;
}

/** Team constructorId to official F1 Cloudinary media slug normalizer */
const TEAM_SLUG_MAP: Record<string, string> = {
  mercedes: 'mercedes',
  ferrari: 'ferrari',
  mclaren: 'mclaren',
  red_bull: 'redbullracing',
  redbull: 'redbullracing',
  redbullracing: 'redbullracing',
  alpine: 'alpine',
  aston_martin: 'astonmartin',
  astonmartin: 'astonmartin',
  williams: 'williams',
  haas: 'haas',
  audi: 'audi',
  cadillac: 'cadillac',
  racing_bulls: 'racingbulls',
  racingbulls: 'racingbulls',
  rb: 'racingbulls',
  alphatauri: 'alphatauri',
  toro_rosso: 'tororosso',
  sauber: 'kicksauber',
  kick_sauber: 'kicksauber',
  kicksauber: 'kicksauber',
  alfa: 'alfaromeo',
  alfa_romeo: 'alfaromeo',
  alfaromeo: 'alfaromeo',
  renault: 'renault',
  force_india: 'forceindia',
  racing_point: 'racingpoint',
};

/** Media slugs that have a white logo in the 2026 folder of the F1 CDN */
const WHITE_LOGO_SLUGS = new Set([
  'mercedes',
  'ferrari',
  'mclaren',
  'redbullracing',
  'alpine',
  'astonmartin',
  'williams',
  'haas',
  'audi',
  'cadillac',
  'racingbulls',
]);

/** Official single-colour white logo for dark backgrounds, or null if the team has none. */
export function getWhiteTeamLogoUrl(constructorId: string): string | null {
  const slug = TEAM_SLUG_MAP[constructorId.toLowerCase()];
  if (!slug || !WHITE_LOGO_SLUGS.has(slug)) return null;
  return `${F1_MEDIA_CDN_URL}/image/upload/v1740000001/common/f1/2026/${slug}/2026${slug}logowhite.svg`;
}

/**
 * Comprehensive F1 Driver Registry with codes, team histories, and media links.
 */
const DRIVER_REGISTRY: Record<string, DriverRegistryEntry> = {
  // ── 2026 Grid ──────────────────────────────────────────────────────────────
  antonelli: { code: 'andant01', defaultTeam: 'mercedes', slug: 'antonelli' },
  russell: {
    code: 'georus01',
    defaultTeam: 'mercedes',
    slug: 'russell',
    history: { '2021': 'williams', '2020': 'williams', '2019': 'williams' },
    damPath: 'G/GEORUS01_George_Russell/georus01.png',
  },
  leclerc: {
    code: 'chalec01',
    defaultTeam: 'ferrari',
    slug: 'leclerc',
    history: { '2018': 'alfaromeo' },
    damPath: 'C/CHALEC01_Charles_Leclerc/chalec01.png',
  },
  hamilton: {
    code: 'lewham01',
    defaultTeam: 'ferrari',
    slug: 'hamilton',
    history: { '2024': 'mercedes', '2023': 'mercedes', '2022': 'mercedes', '2021': 'mercedes', '2020': 'mercedes', '2019': 'mercedes' },
    damPath: 'L/LEWHAM01_Lewis_Hamilton/lewham01.png',
  },
  norris: {
    code: 'lannor01',
    defaultTeam: 'mclaren',
    slug: 'norris',
    damPath: 'L/LANNOR01_Lando_Norris/lannor01.png',
  },
  piastri: {
    code: 'oscpia01',
    defaultTeam: 'mclaren',
    slug: 'piastri',
  },
  max_verstappen: {
    code: 'maxver01',
    defaultTeam: 'redbullracing',
    slug: 'verstappen',
    damPath: 'M/MAXVER01_Max_Verstappen/maxver01.png',
  },
  hadjar: { code: 'isahad01', defaultTeam: 'redbullracing', slug: 'hadjar' },
  lawson: {
    code: 'lialaw01',
    defaultTeam: 'racingbulls',
    slug: 'lawson',
    history: { '2023': 'alphatauri', '2024': 'racingbulls' },
  },
  arvid_lindblad: { code: 'arvlin01', defaultTeam: 'racingbulls', slug: 'lindblad' },
  lindblad: { code: 'arvlin01', defaultTeam: 'racingbulls', slug: 'lindblad' },
  gasly: {
    code: 'piegas01',
    defaultTeam: 'alpine',
    slug: 'gasly',
    history: { '2022': 'alphatauri', '2021': 'alphatauri', '2020': 'alphatauri', '2019': 'redbullracing' },
    damPath: 'P/PIEGAS01_Pierre_Gasly/piegas01.png',
  },
  colapinto: { code: 'fracol01', defaultTeam: 'alpine', slug: 'colapinto', history: { '2024': 'williams' } },
  bearman: { code: 'olibea01', defaultTeam: 'haas', slug: 'bearman', history: { '2024': 'haas' } },
  ocon: {
    code: 'estoco01',
    defaultTeam: 'haas',
    slug: 'ocon',
    history: { '2024': 'alpine', '2023': 'alpine', '2022': 'alpine', '2021': 'alpine', '2020': 'renault' },
    damPath: 'E/ESTOCO01_Esteban_Ocon/estoco01.png',
  },
  bortoleto: { code: 'gabbor01', defaultTeam: 'audi', slug: 'bortoleto' },
  hulkenberg: {
    code: 'nichul01',
    defaultTeam: 'audi',
    slug: 'hulkenberg',
    history: { '2024': 'haas', '2023': 'haas', '2020': 'racingpoint', '2019': 'renault' },
    damPath: 'N/NICHUL01_Nico_Hulkenberg/nichul01.png',
  },
  sainz: {
    code: 'carsai01',
    defaultTeam: 'williams',
    slug: 'sainz',
    history: { '2024': 'ferrari', '2023': 'ferrari', '2022': 'ferrari', '2021': 'ferrari', '2020': 'mclaren', '2019': 'mclaren' },
    damPath: 'C/CARSAI01_Carlos_Sainz/carsai01.png',
  },
  albon: {
    code: 'alealb01',
    defaultTeam: 'williams',
    slug: 'albon',
    history: { '2020': 'redbullracing', '2019': 'tororosso' },
    damPath: 'A/ALEALB01_Alexander_Albon/alealb01.png',
  },
  alonso: {
    code: 'feralo01',
    defaultTeam: 'astonmartin',
    slug: 'alonso',
    history: { '2022': 'alpine', '2021': 'alpine', '2018': 'mclaren' },
    damPath: 'F/FERALO01_Fernando_Alonso/feralo01.png',
  },
  stroll: {
    code: 'lanstr01',
    defaultTeam: 'astonmartin',
    slug: 'stroll',
    history: { '2020': 'racingpoint', '2019': 'racingpoint', '2018': 'williams' },
    damPath: 'L/LANSTR01_Lance_Stroll/lanstr01.png',
  },
  bottas: {
    code: 'valbot01',
    defaultTeam: 'cadillac',
    slug: 'bottas',
    history: { '2024': 'kicksauber', '2023': 'alfaromeo', '2022': 'alfaromeo', '2021': 'mercedes', '2020': 'mercedes' },
    damPath: 'V/VALBOT01_Valtteri_Bottas/valbot01.png',
  },
  perez: {
    code: 'serper01',
    defaultTeam: 'cadillac',
    slug: 'perez',
    history: { '2024': 'redbullracing', '2023': 'redbullracing', '2022': 'redbullracing', '2021': 'redbullracing', '2020': 'racingpoint' },
    damPath: 'S/SERPER01_Sergio_Perez/serper01.png',
  },

  // ── Recent & Historical Drivers ───────────────────────────────────────────
  tsunoda: { code: 'yuktsu01', defaultTeam: 'racingbulls', slug: 'tsunoda', history: { '2023': 'alphatauri', '2022': 'alphatauri', '2021': 'alphatauri' }, damPath: 'Y/YUKTSU01_Yuki_Tsunoda/yuktsu01.png' },
  ricciardo: { code: 'danric01', defaultTeam: 'racingbulls', slug: 'ricciardo', history: { '2023': 'alphatauri', '2022': 'mclaren', '2021': 'mclaren', '2020': 'renault' }, damPath: 'D/DANRIC01_Daniel_Ricciardo/danric01.png' },
  vettel: { code: 'sebvet01', defaultTeam: 'astonmartin', slug: 'vettel', history: { '2020': 'ferrari', '2019': 'ferrari' }, damPath: 'S/SEBVET01_Sebastian_Vettel/sebvet01.png' },
  raikkonen: { code: 'kimrai01', defaultTeam: 'alfaromeo', slug: 'raikkonen', history: { '2018': 'ferrari' }, damPath: 'K/KIMRAI01_Kimi_R%C3%A4ikk%C3%B6nen/kimrai01.png' },
  magnussen: { code: 'kevmag01', defaultTeam: 'haas', slug: 'magnussen', damPath: 'K/KEVMAG01_Kevin_Magnussen/kevmag01.png' },
  kevin_magnussen: { code: 'kevmag01', defaultTeam: 'haas', slug: 'magnussen', damPath: 'K/KEVMAG01_Kevin_Magnussen/kevmag01.png' },
  zhou: { code: 'guazho01', defaultTeam: 'kicksauber', slug: 'zhou', history: { '2023': 'alfaromeo', '2022': 'alfaromeo' }, damPath: 'G/GUAZHO01_Guanyu_Zhou/guazho01.png' },
  sargeant: { code: 'logsar01', defaultTeam: 'williams', slug: 'sargeant', damPath: 'L/LOGSAR01_Logan_Sargeant/logsar01.png' },
  de_vries: { code: 'nycdev01', defaultTeam: 'alphatauri', slug: 'de-vries', damPath: 'N/NYCDEV01_Nyck_de%20Vries/nycdev01.png' },
  giovinazzi: { code: 'antgio01', defaultTeam: 'alfaromeo', slug: 'giovinazzi', damPath: 'A/ANTGIO01_Antonio_Giovinazzi/antgio01.png' },
  latifi: { code: 'niclat01', defaultTeam: 'williams', slug: 'latifi', damPath: 'N/NICLAT01_Nicholas_Latifi/niclat01.png' },
  schumacher: { code: 'micsch02', defaultTeam: 'haas', slug: 'schumacher', damPath: 'M/MICMIC02_Mick_Schumacher/micmic02.png' },
  grosjean: { code: 'romgro01', defaultTeam: 'haas', slug: 'grosjean', damPath: 'R/ROBGRO01_Romain_Grosjean/robgro01.png' },
  kvyat: { code: 'dankvy01', defaultTeam: 'alphatauri', slug: 'kvyat' },
  kubica: { code: 'robkub01', defaultTeam: 'williams', slug: 'kubica' },
};

/** Normalizer for composite Jolpica driver IDs (e.g., kevin_magnussen -> magnussen) */
const DRIVER_KEY_ALIAS: Record<string, string> = {
  kevin_magnussen: 'magnussen',
  'kevin-magnussen': 'magnussen',
  max_verstappen: 'max_verstappen',
  'max-verstappen': 'max_verstappen',
  carlos_sainz: 'sainz',
  'carlos-sainz': 'sainz',
  alexander_albon: 'albon',
  'alexander-albon': 'albon',
  mick_schumacher: 'schumacher',
  'mick-schumacher': 'schumacher',
  nico_hulkenberg: 'hulkenberg',
  'nico-hulkenberg': 'hulkenberg',
  guanyu_zhou: 'zhou',
  'guanyu-zhou': 'zhou',
  logan_sargeant: 'sargeant',
  'logan-sargeant': 'sargeant',
  daniel_ricciardo: 'ricciardo',
  'daniel-ricciardo': 'ricciardo',
  valtteri_bottas: 'bottas',
  'valtteri-bottas': 'bottas',
  sergio_perez: 'perez',
  'sergio-perez': 'perez',
  lance_stroll: 'stroll',
  'lance-stroll': 'stroll',
  pierre_gasly: 'gasly',
  'pierre-gasly': 'gasly',
  esteban_ocon: 'ocon',
  'esteban-ocon': 'ocon',
  charles_leclerc: 'leclerc',
  'charles-leclerc': 'leclerc',
  lewis_hamilton: 'hamilton',
  'lewis-hamilton': 'hamilton',
  george_russell: 'russell',
  'george-russell': 'russell',
  lando_norris: 'norris',
  'lando-norris': 'norris',
  oscar_piastri: 'piastri',
  'oscar-piastri': 'piastri',
  fernando_alonso: 'alonso',
  'fernando-alonso': 'alonso',
  yuki_tsunoda: 'tsunoda',
  'yuki-tsunoda': 'tsunoda',
  liam_lawson: 'lawson',
  'liam-lawson': 'lawson',
  franco_colapinto: 'colapinto',
  'franco-colapinto': 'colapinto',
  oliver_bearman: 'bearman',
  'oliver-bearman': 'bearman',
  gabriel_bortoleto: 'bortoleto',
  'gabriel-bortoleto': 'bortoleto',
  andrea_kimi_antonelli: 'antonelli',
  'andrea-kimi-antonelli': 'antonelli',
  kimi_antonelli: 'antonelli',
  'kimi-antonelli': 'antonelli',
  isack_hadjar: 'hadjar',
  'isack-hadjar': 'hadjar',
  nyck_de_vries: 'de_vries',
  'nyck-de-vries': 'de_vries',
  antonio_giovinazzi: 'giovinazzi',
  'antonio-giovinazzi': 'giovinazzi',
  nicholas_latifi: 'latifi',
  'nicholas-latifi': 'latifi',
  romain_grosjean: 'grosjean',
  'romain-grosjean': 'grosjean',
  daniil_kvyat: 'kvyat',
  'daniil-kvyat': 'kvyat',
  robert_kubica: 'kubica',
  'robert-kubica': 'kubica',
  sebastian_vettel: 'vettel',
  'sebastian-vettel': 'vettel',
  kimi_raikkonen: 'raikkonen',
  'kimi-raikkonen': 'raikkonen',
};

/**
 * Builds the official F1 website Cloudinary URL for a given driver, team, and season.
 * Supports authentic 'left' and 'right' photoshoot orientations on official F1 CDN (2024+).
 */
export function buildF1WebpUrl(
  team: string,
  code: string,
  season: string = '2026',
  orientation: 'left' | 'right' = 'right'
): string {
  const s = String(season);
  const seasonNum = parseInt(s, 10);
  const seasonYear = seasonNum >= 2024 ? String(seasonNum) : '2024';

  let resolvedTeam = TEAM_SLUG_MAP[team.toLowerCase()] ?? team.toLowerCase();
  // In 2024, F1 Cloudinary media pipeline used 'rb' folder slug instead of 'racingbulls'
  if (
    seasonYear === '2024' &&
    (resolvedTeam === 'racingbulls' || team.toLowerCase() === 'rb' || team.toLowerCase() === 'racing_bulls')
  ) {
    resolvedTeam = 'rb';
  }

  const cleanTeam = resolvedTeam.replace(/[^a-z0-9]/g, '');
  const cleanCode = code.toLowerCase().replace(/[^a-z0-9]/g, '');
  const dir = orientation === 'left' ? 'left' : 'right';

  return `${F1_MEDIA_CDN_URL}/image/upload/c_lfill,w_700/q_auto/d_common:f1:${seasonYear}:fallback:driver:${seasonYear}fallbackdriver${dir}.webp/v1740000001/common/f1/${seasonYear}/${cleanTeam}/${cleanCode}/${seasonYear}${cleanTeam}${cleanCode}${dir}.webp`;
}

/**
 * Resolves authentic, season-accurate official F1 driver portrait URL for any given driver, season, and team.
 * For 2024+, supports fetching authentic 'left' or 'right' facing CDN photos (no programmatic CSS flipping).
 * For 2023 and historical seasons, returns the original official F1 DAM cutout.
 */
export function getDriverPhotoUrl(
  driverId: string,
  givenName?: string,
  familyName?: string,
  season: string = '2026',
  constructorId?: string,
  orientation: 'left' | 'right' = 'right'
): string {
  const rawKey = driverId.trim().toLowerCase();
  const key = DRIVER_KEY_ALIAS[rawKey] ?? rawKey;
  const s = String(season);
  const seasonNum = parseInt(s, 10);
  const fallbackYear = !isNaN(seasonNum) && seasonNum >= 2024 ? String(seasonNum) : '2026';
  const dir = orientation === 'left' ? 'left' : 'right';
  const silhouetteUrl = `${F1_MEDIA_CDN_URL}/image/upload/c_lfill,w_700/q_auto/v1740000001/common/f1/${fallbackYear}/fallback/driver/${fallbackYear}fallbackdriver${dir}.webp`;

  // 0. Disambiguation for shared surnames (fathers/sons/brothers across F1 eras)
  const first = (givenName ?? '').trim().toLowerCase();
  if (key === 'verstappen' || key === 'jos_verstappen' || key === 'max_verstappen' || rawKey === 'jos_verstappen') {
    if (first && !first.includes('max')) return silhouetteUrl;
  }
  if (key === 'schumacher' || key === 'michael_schumacher' || key === 'ralf_schumacher' || rawKey === 'michael_schumacher' || rawKey === 'ralf_schumacher') {
    if (first && !first.includes('mick')) return silhouetteUrl;
  }
  if (key === 'magnussen' || key === 'jan_magnussen' || rawKey === 'jan_magnussen') {
    if (first && !first.includes('kevin')) return silhouetteUrl;
  }
  if (key === 'villeneuve' || key === 'gilles_villeneuve' || rawKey === 'gilles_villeneuve') {
    if (first && !first.includes('jacques')) return silhouetteUrl;
  }
  if (key === 'fittipaldi' || key === 'emerson_fittipaldi' || key === 'christian_fittipaldi' || rawKey === 'emerson_fittipaldi') {
    if (first && !first.includes('pietro')) return silhouetteUrl;
  }
  if (key === 'hill' || key === 'graham_hill' || key === 'phil_hill' || rawKey === 'graham_hill' || rawKey === 'phil_hill') {
    if (first && !first.includes('damon')) return silhouetteUrl;
  }
  if (key === 'rosberg' || key === 'keke_rosberg' || rawKey === 'keke_rosberg') {
    if (first && !first.includes('nico')) return silhouetteUrl;
  }
  if (key === 'andretti' || key === 'mario_andretti' || rawKey === 'mario_andretti') {
    if (first && !first.includes('michael')) return silhouetteUrl;
  }
  if (key === 'piquet' && first && !first.includes('nelsinho') && !first.includes('junior') && seasonNum < 2000) {
    return silhouetteUrl;
  }

  const meta = DRIVER_REGISTRY[key] ?? (key === 'verstappen' && first.includes('max') ? DRIVER_REGISTRY['max_verstappen'] : undefined);
  const driverSlug = meta?.slug ?? key.replace(/_/g, '-');

  // 1. Seasons 2024, 2025, 2026: Official modern F1 WebP Cloudinary pipeline with CDN orientation
  if (seasonNum >= 2024) {
    if (meta) {
      let team = meta.defaultTeam;
      if (constructorId && TEAM_SLUG_MAP[constructorId.toLowerCase()]) {
        team = TEAM_SLUG_MAP[constructorId.toLowerCase()];
      } else if (meta.history && meta.history[s]) {
        team = meta.history[s];
      }
      return buildF1WebpUrl(team, meta.code, s, orientation);
    }
  }

  // 2. Season 2023: Official F1 2023 Season Cutouts (fixed DAM bust cutout)
  if (seasonNum === 2023) {
    return `${F1_MEDIA_CDN_URL}/content/dam/fom-website/drivers/2023drivers/${driverSlug}.jpg.transform/2col/image.jpg`;
  }

  // 3. Seasons 2019–2022: Official F1 Season Cutouts (fixed DAM bust cutout)
  if (seasonNum >= 2019 && seasonNum <= 2022) {
    return `${F1_MEDIA_CDN_URL}/content/dam/fom-website/drivers/${seasonNum}drivers/${driverSlug}.png.transform/2col/image.png`;
  }

  // 4. Dedicated F1 Studio Cutout (for 2018 and historical drivers)
  if (meta?.damPath) {
    return `${F1_MEDIA_CDN_URL}/content/dam/fom-website/drivers/${meta.damPath}.transform/2col/image.png`;
  }

  // 5. Dynamic generation for unmapped drivers in modern seasons
  if (givenName && familyName) {
    const givenCode = givenName.replace(/[^a-zA-Z]/g, '').substring(0, 3).toLowerCase();
    const familyCode = familyName.replace(/[^a-zA-Z]/g, '').substring(0, 3).toLowerCase();
    const dynamicCode = `${givenCode}${familyCode}01`;
    const teamSlug = constructorId ? (TEAM_SLUG_MAP[constructorId.toLowerCase()] ?? constructorId) : 'generic';
    const fallbackYear = seasonNum >= 2024 ? String(seasonNum) : '2026';
    return buildF1WebpUrl(teamSlug, dynamicCode, fallbackYear, orientation);
  }

  // 6. Fallback
  return silhouetteUrl;
}
