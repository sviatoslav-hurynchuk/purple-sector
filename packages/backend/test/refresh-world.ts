import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import constructorsRouter from '../src/routes/constructors';
import driversRouter from '../src/routes/drivers';
import headToHeadRouter from '../src/routes/head-to-head';
import openF1Router from '../src/routes/openf1';
import racesRouter from '../src/routes/races';
import reliabilityRouter from '../src/routes/reliability';
import standingsRouter from '../src/routes/standings';

const realFetch = globalThis.fetch;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const SITE = 'https://site.test';
export const SECRET = 'refresh-secret-value';

export interface SiteCall {
  at: number;
  body: any;
  secret: string | null;
  redirect?: string;
}

const split = (ms: number) => {
  const [date, time] = new Date(ms).toISOString().split('T');
  return { date, time: `${time.slice(0, 8)}Z` };
};

const driver = (driverId: string) => ({ driverId, givenName: driverId, familyName: driverId });
const team = (constructorId: string) => ({ constructorId, name: constructorId, nationality: 'British' });

/** A small championship, the site and OpenF1 behind a stubbed fetch. Tests change its fields between runs. */
export class World {
  /** Everything sent, in order: `jolpica <path>`, `openf1 <path>`, `mark`, `open <path>`, `version`. */
  log: string[] = [];
  marks: SiteCall[] = [];
  opened: { path: string; at: number; secret: string | null }[] = [];

  season: string;
  races: any[] = [];
  /** By `season:round`. */
  results: Record<string, any[]> = {};
  sprint: Record<string, any[]> = {};
  qualifying: Record<string, any[]> = {};
  /** By season. */
  standings: Record<string, { round: string; drivers: [string, number][]; teams: [string, number][] } | undefined> = {};
  laps: any[] = [];
  pitStops: any[] = [];
  openF1Laps: any[] = [];
  radio: any[] = [];
  raceControl: any[] = [];
  hasNextRace = true;

  /** Answers matching requests with a status, or never. */
  failing: { match: RegExp; status: number | 'hangs' }[] = [];
  siteStatus = 200;
  /** Changes with every deploy of the site. */
  version = 'v1';
  /** Only for marks, while the site answers everything else. */
  markStatus = 200;
  /** Called with each Jolpica path before it is answered, so that data can change in the middle of a run. */
  onJolpica: (path: string) => void = () => {};
  onMark: (body: any) => Promise<void> | void = () => {};
  onOpen: (path: string) => Promise<void> | void = () => {};

  private readonly realFetch = realFetch;
  private server?: ReturnType<ReturnType<typeof express>['listen']>;
  /** Runs a call outside of the background work that caused it. */
  private readonly outside = AsyncLocalStorage.snapshot();

  constructor() {
    this.season = String(new Date().getFullYear());
  }

  /** Races start the given number of hours from now. Rounds are numbered from 1. */
  schedule(...starts: number[]): void {
    this.races = starts.map((hours, i) => {
      const start = Date.now() + hours * HOUR;
      return {
        season: this.season,
        round: String(i + 1),
        raceName: `Race ${i + 1}`,
        Circuit: { circuitId: `c${i}`, circuitName: `Circuit ${i}`, Location: { locality: `Town ${i}`, country: `Land ${i}` } },
        ...split(start),
        FirstPractice: split(start - 2 * DAY),
        Qualifying: split(start - DAY),
      };
    });
  }

  addSprint(round: string, hoursFromNow: number): void {
    this.races[Number(round) - 1].Sprint = split(Date.now() + hoursFromNow * HOUR);
  }

  finish(round: string, winner = 'norris', season = this.season): void {
    const order = winner === 'norris' ? ['norris', 'hamilton'] : ['hamilton', 'norris'];
    this.results[`${season}:${round}`] = order.map((id, i) => ({
      number: id === 'norris' ? '4' : '44',
      position: String(i + 1),
      positionText: String(i + 1),
      points: i ? '18' : '25',
      grid: String(i + 1),
      laps: '50',
      status: 'Finished',
      Driver: driver(id),
      Constructor: team(id === 'norris' ? 'mclaren' : 'ferrari'),
    }));
  }

  setStandings(round: string, norris: number, hamilton: number, season = this.season): void {
    this.standings[season] = {
      round,
      drivers: [['norris', norris], ['hamilton', hamilton]],
      teams: [['mclaren', norris], ['ferrari', hamilton]],
    };
  }

  /** A season that is over: one race, results and standings. */
  addFinishedSeason(season: string): void {
    this.finish('1', 'norris', season);
    this.setStandings('1', 25, 18, season);
  }

  get requests(): string[] {
    return this.log.filter((line) => line.startsWith('jolpica ')).map((line) => line.slice(8));
  }

  clearLog(): void {
    this.log = [];
    this.marks = [];
    this.opened = [];
  }

  install(): void {
    process.env['REFRESH_SECRET'] = SECRET;
    process.env['FRONTEND_URL'] = SITE;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      this.respond(String(input), init)) as typeof fetch;
  }

  async uninstall(): Promise<void> {
    // Requests left in the queues must not reach the real APIs
    globalThis.fetch = async () => new Response(null, { status: 404 });
    delete process.env['REFRESH_SECRET'];
    delete process.env['FRONTEND_URL'];
    this.server?.closeAllConnections();
    this.server?.close();
  }

  /** What a visitor gets from the real routes of the backend, also while background work is running. */
  async visit(path: string): Promise<{ status: number; body: any }> {
    if (!this.server) {
      this.server = this.outside(() =>
        express()
          .use('/api/races', racesRouter)
          .use('/api/standings', standingsRouter)
          .use('/api/drivers', driversRouter)
          .use('/api/constructors', constructorsRouter)
          .use('/api/openf1', openF1Router)
          .use('/api/head-to-head', headToHeadRouter)
          .use('/api/reliability', reliabilityRouter)
          .listen(0)
      );
      await once(this.server, 'listening');
    }
    const { port } = this.server.address() as AddressInfo;
    return this.outside(async () => {
      const res = await this.realFetch(`http://127.0.0.1:${port}${path}`);
      return { status: res.status, body: await res.json() };
    });
  }

  private async respond(url: string, init?: RequestInit): Promise<Response> {
    if (url.startsWith(SITE)) return this.site(url.slice(SITE.length), init);
    const jolpica = url.match(/ergast\/f1(\/.*)$/)?.[1].replace('.json', '');
    const openF1 = url.match(/openf1\.org\/v1(\/.*)$/)?.[1];
    this.log.push(jolpica ? `jolpica ${jolpica}` : openF1 ? `openf1 ${openF1}` : `other ${url}`);
    const failure = this.failing.find(({ match }) => match.test(url));
    if (failure?.status === 'hangs') return hang(init);
    if (failure) return new Response(null, { status: failure.status });
    if (jolpica) {
      this.onJolpica(jolpica);
      return Response.json(this.jolpica(jolpica));
    }
    if (openF1) return Response.json(this.openF1(openF1));
    return new Response(null, { status: 404 });
  }

  private async site(path: string, init?: RequestInit): Promise<Response> {
    const at = Date.now();
    const secret = new Headers(init?.headers).get('x-refresh-secret');
    if (path !== '/api/refresh') {
      this.log.push(`open ${path}`);
      this.opened.push({ path, at, secret });
      await this.onOpen(path);
      if (this.failing.some(({ match, status }) => status === 'hangs' && match.test(SITE + path))) return hang(init);
      const failure = this.failing.find(({ match }) => match.test(SITE + path))?.status;
      return new Response('<html></html>', { status: typeof failure === 'number' ? failure : this.siteStatus });
    }
    if (init?.method !== 'POST') {
      this.log.push('version');
      return this.siteStatus === 200 ? Response.json({ version: this.version }) : new Response(null, { status: this.siteStatus });
    }
    const body = JSON.parse(String(init.body));
    this.log.push('mark');
    if (this.failing.some(({ match, status }) => status === 'hangs' && match.test(SITE + path))) return hang(init);
    const status = this.siteStatus === 200 ? this.markStatus : this.siteStatus;
    if (status !== 200) return new Response(null, { status });
    this.marks.push({ at, body, secret, redirect: init.redirect });
    await this.onMark(body);
    return Response.json({ refreshed: [] });
  }

  private jolpica(path: string): unknown {
    const [pathname, query = ''] = path.split('?');
    const parts = pathname.split('/').filter(Boolean);
    const table = (races: any[], total = races.length) => ({ MRData: { total: String(total), RaceTable: { Races: races } } });

    if (pathname === '/current/next') {
      const next = this.races.find((race) => Date.parse(`${race.date}T${race.time}`) > Date.now());
      return table(this.hasNextRace && next ? [next] : []);
    }
    if (!/^\d{4}$/.test(parts[0])) return this.career(parts);

    const [season, ...rest] = parts;
    const races = this.racesOf(season);
    if (rest.length === 0) return table(races);
    if (rest[0] === 'drivers' && rest.length === 1) {
      return { MRData: { DriverTable: { Drivers: (this.standings[season]?.drivers ?? []).map(([id]) => driver(id)) } } };
    }
    if (rest[0] === 'constructors') {
      return { MRData: { ConstructorTable: { Constructors: (this.standings[season]?.teams ?? []).map(([id]) => team(id)) } } };
    }
    const subject = rest.at(-1)!;
    if (subject === 'driverStandings' || subject === 'constructorStandings') return this.standingsOf(season, subject);

    const round = /^\d+$/.test(rest[0]) ? rest[0] : undefined;
    const selected = round ? races.filter((race) => race.round === round) : races;
    const list = (field: string, source: Record<string, any[]>) =>
      table(
        selected.flatMap((race) => {
          const entries = source[`${season}:${race.round}`];
          return entries ? [{ ...race, [field]: entries }] : [];
        })
      );
    if (subject === 'results') return list('Results', this.results);
    if (subject === 'sprint') return list('SprintResults', this.sprint);
    if (subject === 'qualifying') return list('QualifyingResults', this.qualifying);
    if (subject === 'laps') return table(this.laps.length ? [{ ...selected[0], Laps: this.laps }] : []);
    if (subject === 'pitstops') return table(this.pitStops.length ? [{ ...selected[0], PitStops: this.pitStops }] : []);
    if (round && rest.length === 1) return table(selected);
    throw new Error(`Unexpected Jolpica request: ${pathname}?${query}`);
  }

  private racesOf(season: string): any[] {
    if (season === this.season) return this.races;
    if (!this.standings[season]) return [];
    const Circuit = { circuitId: 'old', circuitName: 'Old', Location: { locality: 'Old', country: 'Old' } };
    return [{ season, round: '1', raceName: 'Old race', Circuit, date: `${season}-12-05`, time: '13:00:00Z' }];
  }

  private standingsOf(season: string, subject: string): unknown {
    const table = this.standings[season];
    if (!table) return { MRData: { StandingsTable: { StandingsLists: [] } } };
    const rows = (list: [string, number][], entry: (id: string) => object) =>
      list.map(([id, points], i) => ({ position: String(i + 1), points: String(points), wins: '1', ...entry(id) }));
    return {
      MRData: {
        StandingsTable: {
          StandingsLists: [
            {
              season,
              round: table.round,
              ...(subject === 'driverStandings'
                ? { DriverStandings: rows(table.drivers, (id) => ({ Driver: driver(id), Constructors: [] })) }
                : { ConstructorStandings: rows(table.teams, (id) => ({ Constructor: team(id) })) }),
            },
          ],
        },
      },
    };
  }

  /** Answers about a driver or team without a season. */
  private career([kind, id, ...rest]: string[]): unknown {
    if (rest.length === 0) {
      return {
        MRData: { DriverTable: { Drivers: [driver(id)] }, ConstructorTable: { Constructors: [team(id)] } },
      };
    }
    if (rest[0] === 'seasons') return { MRData: { total: '1', SeasonTable: { Seasons: [{ season: this.season }] } } };
    if (rest[0] === 'drivers') return { MRData: { DriverTable: { Drivers: [] } } };
    const wins = Object.values(this.results).filter((list) => list[0][kind === 'drivers' ? 'Driver' : 'Constructor'][`${kind.slice(0, -1)}Id`] === id);
    return { MRData: { total: String(rest[1] === '1' ? wins.length : 3), RaceTable: { Races: [] } } };
  }

  private openF1(path: string): unknown {
    if (path.startsWith('/sessions')) {
      return this.races.map((race, i) => ({
        session_key: 100 + Number(race.round),
        meeting_key: i,
        session_name: 'Race',
        session_type: 'Race',
        circuit_short_name: race.Circuit.circuitName,
        location: race.Circuit.Location.locality,
        country_name: race.Circuit.Location.country,
        date_start: `${race.date}T${race.time}`,
      }));
    }
    if (path.startsWith('/drivers')) return [{ driver_number: 4, first_name: 'Lando', last_name: 'Norris', name_acronym: 'NOR' }];
    if (path.startsWith('/laps')) {
      const lap = path.match(/lap_number=(\d+)/)?.[1];
      return lap ? this.openF1Laps.filter((entry) => entry.lap_number === Number(lap)) : this.openF1Laps;
    }
    if (path.startsWith('/team_radio')) return this.radio;
    if (path.startsWith('/race_control')) return this.raceControl;
    return [];
  }
}

export const openF1Lap = (lap: number, start: number) => ({
  driver_number: 4,
  lap_number: lap,
  lap_duration: 90,
  date_start: new Date(start + lap * 90_000).toISOString(),
});

export const jolpicaLap = (lap: number) => ({
  number: String(lap),
  Timings: [{ driverId: 'norris', position: '1', time: '1:30.000' }],
});

/** Never answers, like a site that accepts the connection and stays silent. */
function hang(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
  });
}
