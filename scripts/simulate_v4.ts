/**
 * Full-season simulation, version 3: event-based expected points.
 *
 * Same protocol as version 2 (squad built before GW1 from prior information,
 * one free transfer per gameweek, legal XI, bench auto-subs, captain from the
 * projections), but the projection is now the event-based engine in
 * services/xp_engine.ts: team attack and defence ratings fitted on team expected
 * goals, Poisson scorelines, recency-weighted player rates with shrinkage, a
 * separate minutes model, and points assembled event by event.
 *
 * Tuning window GW1-6, held out GW7-11.
 *
 * Run: npx tsx scripts/simulate_v3.ts [cachePath]
 */

import * as fs from "node:fs";
import { blendProjectionMaps, DEFAULT_BLEND_WEIGHT } from "../services/blend_projection";
import { buildTeamLookup, marketLambdas, normalizeTeamName, parseFootballDataCsv } from "../services/market_odds";
import {
  aggregateFromHistory,
  CaptainAggregate,
  chooseCaptain,
  DEFAULT_CAPTAIN_WEIGHTS,
  emptyAggregate,
  FixtureContext,
  projectCaptainCandidate,
} from "../services/captaincy_model";
import {
  buildTeamRatings,
  bandPrior,
  expectedGoalsForFixture,
  projectPlayerFixture,
  rateFromMatches,
  seasonPrior,
  MatchSample,
  PriorRates,
  TeamMatchSample,
  TeamRatings,
} from "../services/xp_engine";

const BASE = "https://fantasy.premierleague.com/api";
const ENTRY = 4107702;
const SQUAD_SHAPE: Record<number, number> = { 1: 2, 2: 5, 3: 5, 4: 3 };
const BUDGET = 1000;
let TRAIN = [1, 2, 3, 4, 5, 6];
let HOLDOUT = [7, 8, 9, 10, 11];
let LAST_GW = 11;
const POSITION_CAPTAIN_MULTIPLIER: Record<number, number> = { 1: 0.75, 2: 0.88, 3: 1, 4: 1.05 };

/**
 * Seeded randomness. The squad builder restarts from random legal squads, so
 * without a fixed seed the same settings gave different totals on every run and
 * small differences between variants were partly noise. Every variant now runs
 * on the same seeds and the report shows the mean and the spread.
 */
let RNG: () => number = () => 0.5;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function setSeed(seed: number): void {
  RNG = mulberry32(seed);
}

export interface Strategy {
  weightPer90?: number;
  splitByPosition?: boolean;
  wildcardGw?: number | null;
  /** Play the wildcard on the first gameweek where a full rebuild gains this many projected points. */
  wildcardGainThreshold?: number | null;
  /** Earliest gameweek the wildcard rule may fire. */
  wildcardEarliestGw?: number | null;
  fixedFormation?: [number, number, number] | null;
  /** Ignore players whose prior start share is below this when picking a squad. */
  minPriorStartShare?: number | null;
  tripleCaptainGw?: number | null;
  tripleCaptainThreshold?: number | null;
  /** No chip may fire before this gameweek: the squad has not been observed yet. */
  chipEarliestGw?: number;
  benchBoostGw?: number | null;
  benchBoostThreshold?: number | null;
  freeHitGw?: number | null;
  freeHitThreshold?: number | null;
  hitThreshold?: number | null;
  maxFreeTransfers?: number;
  /** Transfers considered per gameweek. FPL allows more than one; the default keeps one. */
  maxTransfersPerGw?: number;
  premiumMinPrice?: number | null;
  /**
   * Availability repair. The public history only records who actually played, so
   * a player who took no minutes last gameweek is treated as unavailable until he
   * plays again. When this many of the fifteen stopped playing, the squad is
   * rebuilt with the wildcard if it is still there, and a stopped starter is sold
   * for the best available replacement even when the projected gain is small.
   * Null keeps the old behaviour, so earlier numbers stay reproducible.
   */
  repairThreshold?: number | null;
  /**
   * Captain safety: the captain must have played at least this many minutes in
   * his most recent match, because a captain who does not take the pitch scores
   * double nothing. Null keeps the plain highest-projection rule.
   */
  captainRequireLastMinutes?: number | null;
  /**
   * Captain upside. The captain is the one place where a high ceiling is worth
   * more than a safe average, so his score is the projection plus this weight
   * times his recent ceiling (second-best of his last five matches). Zero keeps
   * the plain projection rule.
   */
  captainCeilingWeight?: number | null;
  /**
   * Multi-gameweek planning. A transfer is judged on the points it is projected
   * to add over this gameweek and the next this-many-minus-one, not on the next
   * gameweek alone. Future gameweeks use only what is knowable now: the player's
   * current projection and the fixtures already scheduled, with blanks scoring
   * nothing. One or null keeps the single-gameweek rule.
   */
  plannerHorizon?: number | null;
  /** Projected gain a free transfer must clear before it is made. Default 0.5. */
  transferGainThreshold?: number | null;
  /**
   * Wildcard timing by the season's own history: fire when this week's rebuild
   * gain is in the top slice of every gain seen so far this season, and above an
   * absolute floor. A fixed gameweek is never used.
   */
  wildcardPercentile?: number | null;
  /**
   * Running per-position calibration. The projection regresses toward the mean
   * out of sample, and by different amounts by position, so the squad drifts
   * towards whoever the model is currently flattering. Each gameweek the ratio
   * of what players actually scored to what they were projected, by position, is
   * applied to the next projection. Only past information is used.
   */
  positionCalibration?: boolean | null;
  wildcardMinGain?: number | null;
  premiumMinCount?: number;
  benchBudget?: number | null;
  horizon?: number;
}

export interface PlayerInfo {
  name: string;
  position: number;
  team: number;
  price: number;
}

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "FPL-Expert-season-sim/3.0" },
  });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.json();
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function rowRound(row: Record<string, any>): number | null {
  if (typeof row.round === "number") return row.round;
  if (typeof row.event === "number") return row.event;
  return null;
}

function toSample(row: Record<string, any>): MatchSample {
  const number = (value: any) => {
    const parsed = typeof value === "string" ? parseFloat(value) : Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return {
    round: Number(rowRound(row)) || 0,
    minutes: number(row.minutes),
    starts: number(row.starts),
    xg: number(row.expected_goals),
    xa: number(row.expected_assists),
    goals: number(row.goals_scored),
    assists: number(row.assists),
    bonus: number(row.bonus),
    saves: number(row.saves),
    clean_sheets: number(row.clean_sheets),
    goals_conceded: number(row.goals_conceded),
    defensive_contribution: number(row.defensive_contribution),
    yellow_cards: number(row.yellow_cards),
    red_cards: number(row.red_cards),
  };
}

export interface Dataset {
  players: Map<number, PlayerInfo>;
  history: Map<number, Array<Record<string, any>>>;
  priors: Map<number, PriorRates>;
  fixturesByTeamGw: Map<string, Array<{ opponent: number; is_home: boolean; difficulty: number }>>;
  live: Map<number, Map<number, { points: number; minutes: number }>>;
}

async function loadDataset(cachePath: string): Promise<Dataset> {
  const fs = await import("node:fs");
  const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const players = new Map<number, PlayerInfo>();
  for (const element of cached.bootstrap.elements || []) {
    const id = Number(element.id);
    const data = (cached.history || {})[String(id)] || {};
    const past = Array.isArray(data.history_past) ? data.history_past : [];
    const latest = past[past.length - 1];
    const nowCost = Number(element.now_cost) || 45;
    const price = latest && Number(latest.end_cost) > 0 ? Number(latest.end_cost) : nowCost;
    players.set(id, {
      name: String(element.web_name),
      position: Number(element.element_type),
      team: Number(element.team),
      price,
    });
  }

  const history = new Map<number, Array<Record<string, any>>>();
  const priors = new Map<number, PriorRates>();
  for (const [id, payload] of Object.entries(cached.history || {})) {
    const playerId = Number(id);
    const data = payload as any;
    const rows = data?.history || [];
    history.set(playerId, rows);
    const past = Array.isArray(data?.history_past) ? data.history_past : [];
    const latest = past[past.length - 1];
    const info = players.get(playerId);
    const position = info?.position || 3;
    if (!latest) {
      priors.set(playerId, bandPrior(position, info?.price || 45));
      continue;
    }
    const nineties = (Number(latest.minutes) || 0) / 90;
    priors.set(
      playerId,
      seasonPrior(
        position,
        info?.price || 45,
        {
          minutes: Number(latest.minutes) || 0,
          xg: parseFloat(String(latest.expected_goals ?? "0")) || 0,
          xa: parseFloat(String(latest.expected_assists ?? "0")) || 0,
          bonus: Number(latest.bonus) || 0,
          saves: Number(latest.saves) || 0,
          starts: Number(latest.starts) || 0,
          dc: Number(latest.defensive_contribution) || 0,
          matches: nineties > 0 ? Math.min(38, Math.round(nineties)) : 0,
        }
      )
    );
  }

  const fixturesRaw = await getJson(`${BASE}/fixtures/`);
  const fixturesByTeamGw = new Map<string, Array<{ opponent: number; is_home: boolean; difficulty: number }>>();
  for (const fixture of fixturesRaw) {
    const gw = Number(fixture.event);
    if (!Number.isFinite(gw)) continue;
    const homeKey = `${fixture.team_h}-${gw}`;
    const awayKey = `${fixture.team_a}-${gw}`;
    fixturesByTeamGw.set(homeKey, [
      ...(fixturesByTeamGw.get(homeKey) || []),
      { opponent: Number(fixture.team_a), is_home: true, difficulty: Number(fixture.team_h_difficulty) || 3 },
    ]);
    fixturesByTeamGw.set(awayKey, [
      ...(fixturesByTeamGw.get(awayKey) || []),
      { opponent: Number(fixture.team_h), is_home: false, difficulty: Number(fixture.team_a_difficulty) || 3 },
    ]);
  }

  const live = new Map<number, Map<number, { points: number; minutes: number }>>();
  for (let gw = 1; gw <= LAST_GW; gw += 1) {
    const payload = await getJson(`${BASE}/event/${gw}/live/`);
    const map = new Map<number, { points: number; minutes: number }>();
    for (const element of payload.elements || []) {
      map.set(Number(element.id), {
        points: Number(element.stats?.total_points) || 0,
        minutes: Number(element.stats?.minutes) || 0,
      });
    }
    live.set(gw, map);
  }

  return { players, history, priors, fixturesByTeamGw, live };
}

function teamRatingsFor(dataset: Dataset, gw: number): TeamRatings {
  const xgByFixtureTeam = new Map<string, number>();
  for (const [id, rows] of dataset.history) {
    const team = dataset.players.get(id)?.team;
    if (team === undefined) continue;
    for (const row of rows) {
      const roundNumber = rowRound(row);
      if (roundNumber === null || roundNumber >= gw) continue;
      const fixture = Number(row.fixture);
      if (!Number.isFinite(fixture)) continue;
      const key = `${fixture}-${team}`;
      xgByFixtureTeam.set(key, (xgByFixtureTeam.get(key) || 0) + (parseFloat(String(row.expected_goals ?? "0")) || 0));
    }
  }

  const samples: TeamMatchSample[] = [];
  const seen = new Set<string>();
  for (const [id, rows] of dataset.history) {
    const team = dataset.players.get(id)?.team;
    if (team === undefined) continue;
    for (const row of rows) {
      const roundNumber = rowRound(row);
      if (roundNumber === null || roundNumber >= gw) continue;
      const fixture = Number(row.fixture);
      if (!Number.isFinite(fixture)) continue;
      const key = `${fixture}-${team}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const opponent = Number(row.opponent_team);
      const xgFor = xgByFixtureTeam.get(key) || 0;
      const xgAgainst = xgByFixtureTeam.get(`${fixture}-${opponent}`) || 0;
      samples.push({
        team,
        opponent,
        wasHome: Boolean(row.was_home),
        xgFor,
        xgAgainst,
        goalsFor: Number(row.team_h_score ?? 0) > 0 || Number(row.team_a_score ?? 0) > 0 ? (Boolean(row.was_home) ? Number(row.team_h_score) : Number(row.team_a_score)) : 0,
        goalsAgainst: Boolean(row.was_home) ? Number(row.team_a_score) : Number(row.team_h_score),
        round: roundNumber,
      });
    }
  }
  return buildTeamRatings(samples);
}

// Market-implied expected goals for this season's fixtures, keyed "homeId-awayId".
// Set from main when the --market flag is passed; null means the fitted ratings win.
let MARKET: Map<string, { home: number; away: number }> | null = null;

function expectedPointsFor(dataset: Dataset, gw: number, cutoffGw: number = gw): Map<number, number> {
  const ratings = teamRatingsFor(dataset, gw);
  const samplesBefore = new Map<number, MatchSample[]>();
  for (const [id, rows] of dataset.history) {
    samplesBefore.set(
      id,
      rows
        .filter((row) => {
          const roundNumber = rowRound(row);
          return roundNumber !== null && roundNumber < cutoffGw;
        })
        .map(toSample)
    );
  }

  // Team totals of the same rates, so a player's share of his team's goals is fair.
  const ratesById = new Map<number, ReturnType<typeof rateFromMatches>>();
  const teamXgParts = new Map<number, number[]>();
  const teamXaParts = new Map<number, number[]>();
  for (const [id, info] of dataset.players) {
    const samples = samplesBefore.get(id) || [];
    const prior = dataset.priors.get(id) || bandPrior(info.position, info.price);
    const rates = rateFromMatches(samples, prior);
    ratesById.set(id, rates);
    teamXgParts.set(info.team, [...(teamXgParts.get(info.team) || []), rates.xg90 * rates.startShare]);
    teamXaParts.set(info.team, [...(teamXaParts.get(info.team) || []), rates.xa90 * rates.startShare]);
  }
  // The team's output belongs to the eleven who start, so the denominator is the
  // sum of the eleven largest contributions, not the whole squad's.
  const topElevenSum = (parts: number[] | undefined): number =>
    (parts || []).sort((a, b) => b - a).slice(0, 11).reduce((sum, value) => sum + value, 0);
  const teamXg90 = new Map<number, number>();
  const teamXa90 = new Map<number, number>();
  for (const [team, parts] of teamXgParts) teamXg90.set(team, topElevenSum(parts));
  for (const [team, parts] of teamXaParts) teamXa90.set(team, topElevenSum(parts));

  const out = new Map<number, number>();
  for (const [id, info] of dataset.players) {
    const fixtures = dataset.fixturesByTeamGw.get(`${info.team}-${gw}`) || [];
    if (fixtures.length === 0) {
      out.set(id, 0);
      continue;
    }
    let total = 0;
    for (const fixture of fixtures) {
      const homeId = fixture.is_home ? info.team : fixture.opponent;
      const awayId = fixture.is_home ? fixture.opponent : info.team;
      const fromMarket = MARKET?.get(`${homeId}-${awayId}`);
      const pair = fromMarket ?? expectedGoalsForFixture(homeId, awayId, ratings);
      const goals = pair.home;
      const goalsAgainst = pair.away;
      const projection = projectPlayerFixture({
        position: info.position,
        rates: ratesById.get(id)!,
        goalsFor: goals,
        goalsAgainst,
        teamGoalsPerMatch: Math.max(0.5, ratings.leagueAverageGoals * (ratings.attack.get(info.team) ?? 1)),
      });
      total += projection.expected_points;
    }
    out.set(id, total);
  }
  return out;
}

/**
 * The per-90 projection the app ships: aggregate from match history (or the
 * previous season when there is none), then expected points with fixture
 * multipliers.
 */
function per90ExpectedFor(dataset: Dataset, gw: number, cutoffGw: number = gw): Map<number, number> {
  const out = new Map<number, number>();
  for (const [id, info] of dataset.players) {
    const rows = (dataset.history.get(id) || []).filter((row) => {
      const roundNumber = rowRound(row);
      return roundNumber !== null && roundNumber < cutoffGw;
    });
    let aggregate: CaptainAggregate;
    if (rows.length === 0) {
      const prior = dataset.priors.get(id);
      const position = info.position;
      aggregate = { ...emptyAggregate(position), matches: 38 };
      if (prior) {
        aggregate.appearances = Math.round(38 * prior.startShare);
        aggregate.starts = aggregate.appearances;
        aggregate.minutes = aggregate.appearances * 80;
        aggregate.xg = (prior.xg90 * aggregate.minutes) / 90;
        aggregate.xa = (prior.xa90 * aggregate.minutes) / 90;
        aggregate.bonus = (prior.bonus90 * aggregate.minutes) / 90;
        aggregate.saves = (prior.saves90 * aggregate.minutes) / 90;
        aggregate.clean_sheets = 0.25 * aggregate.appearances;
        aggregate.goals_conceded = 1.4 * aggregate.appearances;
      }
    } else {
      const samples = rows.map(toSample);
      aggregate = aggregateFromHistory(info.position, rows, Math.max(1, cutoffGw - 1));
      const recent = samples.slice(-3);
      let recentMinutes = 0;
      let recentXg = 0;
      let recentXa = 0;
      for (const row of recent) {
        recentMinutes += row.minutes;
        recentXg += row.xg;
        recentXa += row.xa;
      }
      if (recentMinutes > 0) {
        aggregate.recent_xg90 = (recentXg / recentMinutes) * 90;
        aggregate.recent_xa90 = (recentXa / recentMinutes) * 90;
      }
    }
    const fixtures: FixtureContext[] = (dataset.fixturesByTeamGw.get(`${info.team}-${gw}`) || []).map((fixture) => ({
      difficulty: fixture.difficulty,
      is_home: fixture.is_home,
    }));
    out.set(id, projectCaptainCandidate(aggregate, fixtures, DEFAULT_CAPTAIN_WEIGHTS).expected_points);
  }
  return out;
}

/**
 * An alternative projection, for evaluating a fitted model through the whole
 * manager simulation rather than per player. It is only consulted when the
 * caller asks for the honest cutoff, because the override builds its own
 * features from data before the gameweek.
 */
let EXPECTED_OVERRIDE: ((dataset: Dataset, gw: number) => Map<number, number>) | null = null;

export function setExpectedOverride(fn: ((dataset: Dataset, gw: number) => Map<number, number>) | null): void {
  EXPECTED_OVERRIDE = fn;
}

/** The projection as shipped, with no override in the way. */
export function shippedExpected(
  dataset: Dataset,
  gw: number,
  weightPer90: number,
  splitByPosition = false,
  cutoffGw: number = gw
): Map<number, number> {
  return baseExpected(dataset, gw, weightPer90, splitByPosition, cutoffGw);
}

export function blendExpected(
  dataset: Dataset,
  gw: number,
  weightPer90: number,
  splitByPosition: boolean,
  cutoffGw: number = gw
): Map<number, number> {
  if (EXPECTED_OVERRIDE && cutoffGw === gw) return EXPECTED_OVERRIDE(dataset, gw);
  return baseExpected(dataset, gw, weightPer90, splitByPosition, cutoffGw);
}

function baseExpected(
  dataset: Dataset,
  gw: number,
  weightPer90: number,
  splitByPosition: boolean,
  cutoffGw: number = gw
): Map<number, number> {
  const engine = expectedPointsFor(dataset, gw, cutoffGw);
  const per90 = per90ExpectedFor(dataset, gw, cutoffGw);
  if (!splitByPosition) return blendProjectionMaps(per90, engine, weightPer90);
  // Variant kept for the record: engine alone for keepers and defenders.
  const out = new Map<number, number>();
  for (const [id, info] of dataset.players) {
    const weight = info.position === 1 || info.position === 2 ? 0 : weightPer90;
    out.set(id, blendProjectionMaps(new Map([[id, per90.get(id) || 0]]), new Map([[id, engine.get(id) || 0]]), weight).get(id)!);
  }
  return out;
}

let FIXED_FORMATION: [number, number, number] | null = null;


/**
 * Projected points over the planning horizon, using only what is known at the
 * time of the decision: the current projection for this gameweek, and for later
 * gameweeks the same projection scaled by that gameweek's scheduled fixture
 * difficulty and venue, with a blank gameweek scoring nothing. No future result
 * is read.
 */
function horizonExpected(
  dataset: Dataset,
  gw: number,
  expected: Map<number, number>,
  horizon: number
): Map<number, number> {
  const out = new Map<number, number>();
  for (const [id, info] of dataset.players) {
    let total = expected.get(id) || 0;
    for (let step = 1; step < horizon; step += 1) {
      const fixtures = dataset.fixturesByTeamGw.get(`${info.team}-${gw + step}`) || [];
      if (fixtures.length === 0) continue;
      const difficulty = fixtures.reduce((sum, fixture) => sum + fixture.difficulty, 0) / fixtures.length;
      const home = fixtures[0].is_home ? 1 : 0;
      const factor = Math.max(0.35, 1 + (3 - difficulty) * 0.14 + (home ? 0.05 : -0.03));
      total += (expected.get(id) || 0) * factor;
    }
    out.set(id, total);
  }
  return out;
}

function bestXi(
  squad: number[],
  expected: Map<number, number>,
  positionOf: Map<number, number>
): { xi: number[]; value: number } {
  const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const id of squad) byPosition[positionOf.get(id) || 3].push(id);
  for (const position of [1, 2, 3, 4]) {
    byPosition[position].sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));
  }
  let best: number[] = [];
  let bestValue = -Infinity;
  const formations: Array<[number, number, number]> = FIXED_FORMATION ? [FIXED_FORMATION] : [];
  if (!FIXED_FORMATION) {
    for (let def = 3; def <= 5; def += 1) for (let mid = 2; mid <= 5; mid += 1) for (let fwd = 1; fwd <= 3; fwd += 1) formations.push([def, mid, fwd]);
  }
  for (const [def, mid, fwd] of formations) {
    {
      {
        if (1 + def + mid + fwd !== 11) continue;
        if (byPosition[2].length < def || byPosition[3].length < mid || byPosition[4].length < fwd) continue;
        const xi = [byPosition[1][0], ...byPosition[2].slice(0, def), ...byPosition[3].slice(0, mid), ...byPosition[4].slice(0, fwd)];
        const value = xi.reduce((sum, id) => sum + (expected.get(id) || 0), 0);
        if (value > bestValue) {
          bestValue = value;
          best = xi;
        }
      }
    }
  }
  return { xi: best, value: bestValue };
}

let MIN_PRIOR_START_SHARE = 0;

/**
 * A player who barely started last season is not a pick, however cheap he is:
 * without this the squad builder happily fills the bench, and sometimes the XI,
 * with fringe players who score nothing.
 */
function isSelectable(dataset: Dataset, id: number): boolean {
  if (MIN_PRIOR_START_SHARE <= 0) return true;
  const prior = dataset.priors.get(id);
  if (!prior) return true;
  return prior.startShare >= MIN_PRIOR_START_SHARE;
}

function buildInitialSquad(dataset: Dataset, expected: Map<number, number>, positionOf: Map<number, number>): number[] {
  const priceOf = (id: number) => dataset.players.get(id)?.price || 45;
  const clubOf = (id: number) => dataset.players.get(id)?.team || 0;
  const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const [id, info] of dataset.players) {
    if (!isSelectable(dataset, id)) continue;
    byPosition[info.position].push(id);
  }
  for (const position of [1, 2, 3, 4]) byPosition[position].sort((a, b) => priceOf(a) - priceOf(b));

  const squad: number[] = [];
  const clubCount = new Map<number, number>();
  for (const position of [1, 2, 3, 4]) {
    let picked = 0;
    for (const id of byPosition[position]) {
      if (picked >= SQUAD_SHAPE[position]) break;
      const club = clubOf(id);
      if ((clubCount.get(club) || 0) >= 3) continue;
      squad.push(id);
      clubCount.set(club, (clubCount.get(club) || 0) + 1);
      picked += 1;
    }
  }

  const pool: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const position of [1, 2, 3, 4]) {
    pool[position] = [...byPosition[position]].sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0)).slice(0, 60);
  }
  const totalPrice = (ids: number[]) => ids.reduce((sum, id) => sum + priceOf(id), 0);

  // Hill-climb, then restart from random legal squads and keep the best, because
  // a single climb from the cheapest fifteen gets stuck in a local optimum.
  const climb = (start: number[]): number[] => {
    let current = [...start];
    for (let guard = 0; guard < 400; guard += 1) {
      const value = bestXi(current, expected, positionOf).value;
      const price = totalPrice(current);
      let best: { sell: number; buy: number; gain: number } | null = null;
      for (const sell of current) {
        const position = positionOf.get(sell) || 3;
        for (const buy of pool[position]) {
          if (current.includes(buy)) continue;
          if (price - priceOf(sell) + priceOf(buy) > BUDGET) continue;
          if (current.filter((id) => id !== sell && clubOf(id) === clubOf(buy)).length >= 3) continue;
          const trial = current.map((id) => (id === sell ? buy : id));
          const gain = bestXi(trial, expected, positionOf).value - value;
          if (!best || gain > best.gain) best = { sell, buy, gain };
        }
      }
      if (!best || best.gain <= 0.02) break;
      current[current.indexOf(best.sell)] = best.buy;
    }
    return current;
  };

  let bestSquad = climb(squad);
  let bestValue = bestXi(bestSquad, expected, positionOf).value;
  for (let restart = 0; restart < 24; restart += 1) {
    // random legal start: cheapest fifteen, then a handful of random swaps
    let candidate = [...squad];
    for (let swap = 0; swap < 12; swap += 1) {
      const sell = candidate[Math.floor(RNG() * candidate.length)];
      const position = positionOf.get(sell) || 3;
      const options = pool[position].filter((id) => !candidate.includes(id));
      if (options.length === 0) continue;
      const buy = options[Math.floor(RNG() * options.length)];
      const price = totalPrice(candidate);
      if (price - priceOf(sell) + priceOf(buy) > BUDGET) continue;
      if (candidate.filter((id) => id !== sell && clubOf(id) === clubOf(buy)).length >= 3) continue;
      candidate = candidate.map((id) => (id === sell ? buy : id));
    }
    const climbed = climb(candidate);
    const value = bestXi(climbed, expected, positionOf).value;
    if (value > bestValue) {
      bestValue = value;
      bestSquad = climbed;
    }
  }
  // The climb stops as soon as the eleven stops improving, which can leave a
  // chunk of the budget idle (2023-24 opened with 12.0m unspent). A real manager
  // spends it: bench players score through autosubs and the bench boost, so the
  // remaining money goes into bench quality without ever weakening the eleven.
  const spendLeftover = (start: number[]): number[] => {
    let current = [...start];
    const xiValue = (ids: number[]) => bestXi(ids, expected, positionOf).value;
    const benchValue = (ids: number[]) => {
      const { xi } = bestXi(ids, expected, positionOf);
      return ids.filter((id) => !xi.includes(id)).reduce((sum, id) => sum + (expected.get(id) || 0), 0);
    };
    const baseXi = xiValue(current);
    for (let guard = 0; guard < 60; guard += 1) {
      const price = totalPrice(current);
      const currentBench = benchValue(current);
      let best: { sell: number; buy: number; gain: number } | null = null;
      for (const sell of current) {
        const position = positionOf.get(sell) || 3;
        for (const buy of pool[position]) {
          if (current.includes(buy)) continue;
          if (price - priceOf(sell) + priceOf(buy) > BUDGET) continue;
          if (current.filter((id) => id !== sell && clubOf(id) === clubOf(buy)).length >= 3) continue;
          const trial = current.map((id) => (id === sell ? buy : id));
          if (xiValue(trial) < baseXi - 0.02) continue;
          const gain = benchValue(trial) - currentBench;
          if (gain > 0.02 && (!best || gain > best.gain)) best = { sell, buy, gain };
        }
      }
      if (!best) break;
      current = current.map((id) => (id === best!.sell ? best!.buy : id));
    }
    return current;
  };
  bestSquad = spendLeftover(bestSquad);
  return bestSquad;
}

/** The best XI available in the whole game, used to judge whether a free hit is worth it. */
function bestGlobalXi(expected: Map<number, number>, positionOf: Map<number, number>): number {
  const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const [id, position] of positionOf) byPosition[position].push(id);
  for (const position of [1, 2, 3, 4]) {
    byPosition[position].sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));
  }
  let best = -Infinity;
  for (let def = 3; def <= 5; def += 1) {
    for (let mid = 2; mid <= 5; mid += 1) {
      for (let fwd = 1; fwd <= 3; fwd += 1) {
        if (1 + def + mid + fwd !== 11) continue;
        const xi = [byPosition[1][0], ...byPosition[2].slice(0, def), ...byPosition[3].slice(0, mid), ...byPosition[4].slice(0, fwd)];
        const value = xi.reduce((sum, id) => sum + (expected.get(id) || 0), 0);
        if (value > best) best = value;
      }
    }
  }
  return best;
}

/** Rebuild the squad from scratch with the money it is worth, the way a wildcard does. */
function wildcardSquad(
  dataset: Dataset,
  expected: Map<number, number>,
  positionOf: Map<number, number>,
  currentSquad: number[]
): number[] {
  const priceOf = (id: number) => dataset.players.get(id)?.price || 45;
  const budget = Math.min(BUDGET, currentSquad.reduce((sum, id) => sum + priceOf(id), 0));
  const clubOf = (id: number) => dataset.players.get(id)?.team || 0;
  const pool: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const [id, info] of dataset.players) pool[info.position].push(id);
  for (const position of [1, 2, 3, 4]) {
    pool[position] = pool[position]
      .sort(
        (a, b) =>
          (expected.get(b) || 0) / Math.max(1, priceOf(b)) - (expected.get(a) || 0) / Math.max(1, priceOf(a))
      )
      .slice(0, 70);
  }

  let best: number[] = [...currentSquad];
  let bestValue = bestXi(best, expected, positionOf).value;
  for (let restart = 0; restart < 12; restart += 1) {
    let candidate: number[] = [];
    const clubCount = new Map<number, number>();
    for (const position of [1, 2, 3, 4]) {
      const options = pool[position].slice(restart * 4);
      for (const id of options) {
        if (candidate.filter((x) => positionOf.get(x) === position).length >= SQUAD_SHAPE[position]) break;
        if ((clubCount.get(clubOf(id)) || 0) >= 3) continue;
        if (candidate.reduce((sum, x) => sum + priceOf(x), 0) + priceOf(id) > budget) continue;
        candidate.push(id);
        clubCount.set(clubOf(id), (clubCount.get(clubOf(id)) || 0) + 1);
      }
    }
    if (candidate.length !== 15) continue;
    for (let guard = 0; guard < 200; guard += 1) {
      const value = bestXi(candidate, expected, positionOf).value;
      const price = candidate.reduce((sum, id) => sum + priceOf(id), 0);
      let move: { sell: number; buy: number; gain: number } | null = null;
      for (const sell of candidate) {
        const position = positionOf.get(sell) || 3;
        for (const buy of pool[position]) {
          if (candidate.includes(buy)) continue;
          if (price - priceOf(sell) + priceOf(buy) > budget) continue;
          if (candidate.filter((id) => id !== sell && clubOf(id) === clubOf(buy)).length >= 3) continue;
          const trial = candidate.map((id) => (id === sell ? buy : id));
          const gain = bestXi(trial, expected, positionOf).value - value;
          if (!move || gain > move.gain) move = { sell, buy, gain };
        }
      }
      if (!move || move.gain <= 0.02) break;
      candidate = candidate.map((id) => (id === move!.sell ? move!.buy : id));
    }
    const value = bestXi(candidate, expected, positionOf).value;
    if (value > bestValue) {
      bestValue = value;
      best = candidate;
    }
  }
  return best;
}

export interface SeasonResult {
  label: string;
  total: number;
  trainPoints: number;
  holdoutPoints: number;
  oracleTotal: number;
  chipsUsed: Array<{ chip: string; gw: number; points: number }>;
  rows: Array<Record<string, any>>;
  initialSquad: string[];
  transfers: Array<Record<string, any>>;
}

export function simulateSeason(dataset: Dataset, strategy: Strategy, label: string): SeasonResult {
  // Per-season memory for the adaptive wildcard rule.
  (globalThis as any).__wcGains = [];
  const weightPer90 = strategy.weightPer90 ?? 0.7;
  const splitByPosition = strategy.splitByPosition ?? false;
  const horizon = Math.max(1, strategy.horizon ?? 1);
  const positionOf = new Map<number, number>();
  for (const [id, info] of dataset.players) positionOf.set(id, info.position);
  const priceOf = (id: number) => dataset.players.get(id)?.price || 45;
  const clubOf = (id: number) => dataset.players.get(id)?.team || 0;

  // A projection for a future gameweek must use only what was known when the
  // decision was made, so the history cutoff stays at the decision gameweek and
  // only the fixtures move forward. Without this a multi-gameweek horizon reads
  // the results of the gameweek being decided.
  const expectedCache = new Map<string, Map<number, number>>();
  const expectedFor = (targetGw: number, cutoffGw: number = targetGw): Map<number, number> => {
    const key = `${targetGw}|${cutoffGw}`;
    if (!expectedCache.has(key)) {
      expectedCache.set(key, blendExpected(dataset, targetGw, weightPer90, splitByPosition, cutoffGw));
    }
    return expectedCache.get(key)!;
  };
  const horizonMap = (gw: number): Map<number, number> => {
    const out = new Map<number, number>();
    for (const id of positionOf.keys()) {
      let sum = 0;
      for (let step = 0; step < horizon; step += 1) {
        sum += expectedFor(Math.min(LAST_GW, gw + step), gw).get(id) || 0;
      }
      out.set(id, sum);
    }
    return out;
  };
  const valueAt = (gw: number): Map<number, number> => (horizon === 1 ? expectedFor(gw) : horizonMap(gw));

  FIXED_FORMATION = strategy.fixedFormation ?? null;
  MIN_PRIOR_START_SHARE = strategy.minPriorStartShare ?? 0;
  const opening = valueAt(1);
  let squad = buildInitialSquad(dataset, opening, positionOf);

  if (strategy.premiumMinPrice) {
    const premiumPrice = strategy.premiumMinPrice;
    const need = strategy.premiumMinCount ?? 2;
    const current = squad.filter((id) => priceOf(id) >= premiumPrice).length;
    for (let missing = need - current; missing > 0; missing -= 1) {
      const buy = [...positionOf.keys()]
        .filter((id) => priceOf(id) >= premiumPrice && !squad.includes(id))
        .sort((a, b) => (opening.get(b) || 0) - (opening.get(a) || 0))[0];
      if (buy === undefined) break;
      const position = positionOf.get(buy) || 3;
      const sell = squad
        .filter((id) => (positionOf.get(id) || 3) === position)
        .sort((a, b) => (opening.get(a) || 0) - (opening.get(b) || 0))[0];
      if (sell === undefined) break;
      squad = squad.map((id) => (id === sell ? buy : id));
    }
  }

  if (strategy.benchBudget) {
    const cap = strategy.benchBudget;
    for (let guard = 0; guard < 30; guard += 1) {
      const { xi } = bestXi(squad, opening, positionOf);
      const bench = squad.filter((id) => !xi.includes(id));
      const benchSpend = bench.reduce((sum, id) => sum + priceOf(id), 0);
      if (benchSpend <= cap) break;
      const expensive = bench.sort((a, b) => priceOf(b) - priceOf(a))[0];
      const position = positionOf.get(expensive) || 3;
      const buy = [...positionOf.keys()]
        .filter((id) => (positionOf.get(id) || 3) === position && !squad.includes(id))
        .filter((id) => priceOf(id) < priceOf(expensive))
        .filter((id) => squad.filter((x) => x !== expensive && clubOf(x) === clubOf(id)).length < 3)
        .sort((a, b) => (opening.get(b) || 0) - (opening.get(a) || 0))[0];
      if (buy === undefined) break;
      squad = squad.map((id) => (id === expensive ? buy : id));
    }
  }

  const initialSquad = [...squad];
  let bank = BUDGET - squad.reduce((sum, id) => sum + priceOf(id), 0);
  let freeTransfers = 1;
  const maxFreeTransfers = Math.max(1, strategy.maxFreeTransfers ?? 1);
  const usedChips = new Set<string>();
  const chipsUsed: Array<{ chip: string; gw: number; points: number }> = [];
  const rows: Array<Record<string, any>> = [];
  const transfers: Array<Record<string, any>> = [];
  let cumulative = 0;
  let trainPoints = 0;
  let holdoutPoints = 0;
  let oracleTotal = 0;

  // Running totals for the position calibration: projected versus actual.
  const calibrationTotals = new Map<number, { predicted: number; actual: number }>();

  for (let gw = 1; gw <= LAST_GW; gw += 1) {
    const baseExpected = valueAt(gw);
    let expected = baseExpected;
    if (strategy.positionCalibration) {
      const factor = (id: number) => {
        const position = positionOf.get(id) || 3;
        const totals = calibrationTotals.get(position);
        if (!totals || totals.predicted < 20 || totals.actual <= 0) return 1;
        return Math.max(0.8, Math.min(1.25, totals.actual / totals.predicted));
      };
      expected = new Map([...baseExpected.entries()].map(([id, value]) => [id, value * factor(id)]));
    }
    let gwPoints = 0;

    // FPL allows one chip per gameweek, so a chip spent here blocks the others.
    let chipThisGameweek: string | null = null;

    const fixturesThisGw = (team: number): boolean => (dataset.fixturesByTeamGw.get(`${team}-${gw}`) || []).length > 0;
    // A chip is a decision about a squad that has actually played. Before the
    // window opens there is nothing to react to, so every rule below is gated.
    const chipWindowOpen = gw >= (strategy.chipEarliestGw ?? 1);

    // Who stopped playing: minutes in the most recent match, before this one.
    // Only point-in-time information, and only what actually happened.
    const lastGwLive = dataset.live.get(gw - 1) || new Map<number, { points: number; minutes: number }>();
    // Only the men actually picked in the eleven matter: a bench player who did
    // not play is not a hole in the team.
    const pickedNow = gw > 1 ? bestXi(squad, expected, positionOf).xi : [];
    const stopped =
      gw > 1 && (strategy.repairThreshold ?? null) !== null
        ? pickedNow.filter((id) => (lastGwLive.get(id)?.minutes ?? 0) === 0)
        : [];
    const needsRepair =
      (strategy.repairThreshold ?? null) !== null && stopped.length >= (strategy.repairThreshold as number);

    if (!usedChips.has("wildcard") && chipThisGameweek === null) {
      const before = bestXi(squad, expected, positionOf).value;
      const fixed = strategy.wildcardGw === gw;
      const allowed =
        strategy.wildcardEarliestGw === null ||
        strategy.wildcardEarliestGw === undefined ||
        gw >= strategy.wildcardEarliestGw;
      let rebuild: number[] | null = null;
      let gain = 0;
      if (!fixed && allowed && strategy.wildcardGainThreshold !== null && strategy.wildcardGainThreshold !== undefined) {
        // The manager rebuilds when the fifteen it would pick now is worth this
        // much more than the fifteen it holds, using only current information.
        rebuild = wildcardSquad(dataset, expected, positionOf, squad);
        gain = bestXi(rebuild, expected, positionOf).value - before;
      }
      // A squad that has stopped being picked is rebuilt even when the gain
      // rule would not fire: the wildcard repairs a broken fifteen.
      // Adaptive rule: compare this week's rebuild gain with every gain the
      // season has produced so far, so a quiet season does not wait for a number
      // it will never reach and a wild season does not fire on noise.
      let adaptive = false;
      if (rebuild) {
        const history = (globalThis as any).__wcGains as number[] | undefined;
        const gains: number[] = history || [];
        if (
          (strategy.wildcardPercentile ?? null) !== null &&
          gains.length >= 6 &&
          gain >= (strategy.wildcardMinGain ?? 8)
        ) {
          const sorted = [...gains].sort((a, b) => a - b);
          const bar = sorted[Math.min(sorted.length - 1, Math.floor((strategy.wildcardPercentile as number) * sorted.length))];
          adaptive = gain >= bar;
        }
      }
      if (rebuild) {
        const store = ((globalThis as any).__wcGains as number[] | undefined) || [];
        store.push(gain);
        (globalThis as any).__wcGains = store;
      }
      if (fixed || needsRepair || adaptive || (rebuild && gain >= (strategy.wildcardGainThreshold as number))) {
        squad = rebuild ?? wildcardSquad(dataset, expected, positionOf, squad);
        bank = Math.max(0, BUDGET - squad.reduce((sum, id) => sum + priceOf(id), 0));
        usedChips.add("wildcard");
        chipThisGameweek = "wildcard";
        chipsUsed.push({ chip: "wildcard", gw, points: round(bestXi(squad, expected, positionOf).value - before) });
        freeTransfers = 1;
      }
    }

    // The transfer decision can look further ahead than the team sheet does.
    const planning =
      (strategy.plannerHorizon ?? 1) > 1
        ? horizonExpected(dataset, gw, expected, strategy.plannerHorizon as number)
        : expected;
    for (let step = 0; step < Math.max(1, strategy.maxTransfersPerGw ?? 1); step += 1) {
      const currentValue = bestXi(squad, planning, positionOf).value;
      const budget = squad.reduce((sum, id) => sum + priceOf(id), 0) + bank;
      let best: { sell: number; buy: number; gain: number } | null = null;
      for (const sell of squad) {
        const position = positionOf.get(sell) || 3;
        for (const [buy, info] of dataset.players) {
          if (info.position !== position || squad.includes(buy)) continue;
          if (!isSelectable(dataset, buy)) continue;
          if (budget - priceOf(sell) + priceOf(buy) > BUDGET) continue;
          if (squad.filter((id) => id !== sell && clubOf(id) === clubOf(buy)).length >= 3) continue;
          const trial = squad.map((id) => (id === sell ? buy : id));
          const gain = bestXi(trial, planning, positionOf).value - currentValue;
          if (!best || gain > best.gain) best = { sell, buy, gain };
        }
      }
      if (best) {
        const free = freeTransfers > 0;
        // Selling a man who did not play last gameweek needs less persuasion than
        // a normal upgrade: he is not currently a football player in this squad.
        const stale = stopped.includes(best.sell);
        const freeBar = strategy.transferGainThreshold ?? 0.5;
        const worthIt = free
          ? best.gain > (stale ? 0 : freeBar)
          : strategy.hitThreshold !== null &&
            strategy.hitThreshold !== undefined &&
            best.gain > strategy.hitThreshold;
        if (!worthIt) break;
        if (free) freeTransfers -= 1;
        else gwPoints -= 4;
        bank += priceOf(best.sell) - priceOf(best.buy);
        squad = squad.map((id) => (id === best!.sell ? best!.buy : id));
        transfers.push({
          gw,
          out: dataset.players.get(best.sell)?.name,
          in: dataset.players.get(best.buy)?.name,
          gain: round(best.gain),
          hit: !free,
        });
      } else {
        break;
      }
    }

    const squadXi = bestXi(squad, expected, positionOf);
    let xi = squadXi.xi;
    const ownBench = squad
      .filter((id) => !squadXi.xi.includes(id))
      .sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));

    // Free hit: only worth it when the squad cannot field a full side, which is
    // what a blank gameweek looks like. There is none in GW1-11, so on a rule it
    // is never spent here.
    if (!usedChips.has("free_hit") && chipThisGameweek === null) {
      const blanks = squad.filter((id) => !fixturesThisGw(dataset.players.get(id)?.team || 0)).length;
      const fixed = strategy.freeHitGw === gw;
      const rule =
        chipWindowOpen &&
        strategy.freeHitThreshold !== null &&
        strategy.freeHitThreshold !== undefined &&
        blanks >= strategy.freeHitThreshold;
      if (fixed || rule) {
        const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
        for (const [id, position] of positionOf) byPosition[position].push(id);
        for (const position of [1, 2, 3, 4]) {
          byPosition[position].sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));
        }
        let bestLine: number[] = [];
        let bestValue = -Infinity;
        for (let def = 3; def <= 5; def += 1) {
          for (let mid = 2; mid <= 5; mid += 1) {
            for (let fwd = 1; fwd <= 3; fwd += 1) {
              if (1 + def + mid + fwd !== 11) continue;
              const line = [
                byPosition[1][0],
                ...byPosition[2].slice(0, def),
                ...byPosition[3].slice(0, mid),
                ...byPosition[4].slice(0, fwd),
              ];
              const value = line.reduce((sum, id) => sum + (expected.get(id) || 0), 0);
              if (value > bestValue) {
                bestValue = value;
                bestLine = line;
              }
            }
          }
        }
        xi = bestLine;
        usedChips.add("free_hit");
        chipThisGameweek = "free_hit";
        chipsUsed.push({ chip: "free_hit", gw, points: round(bestValue - squadXi.value) });
      }
    }

    const minutes = dataset.live.get(gw) || new Map<number, { points: number; minutes: number }>();
    const played = (id: number) => (minutes.get(id)?.minutes || 0) > 0;
    const bench = ownBench;
    let finalXi = [...xi];
    for (const substitute of bench) {
      if ((positionOf.get(substitute) || 3) === 1) continue;
      const blank = finalXi.find((id) => !played(id));
      if (!blank) break;
      const candidate = finalXi.map((id) => (id === blank ? substitute : id));
      const counts = { 1: 0, 2: 0, 3: 0, 4: 0 } as Record<number, number>;
      for (const id of candidate) counts[positionOf.get(id) || 3] += 1;
      if (counts[1] === 1 && counts[2] >= 3 && counts[2] <= 5 && counts[3] >= 2 && counts[3] <= 5 && counts[4] >= 1 && counts[4] <= 3) {
        finalXi = candidate;
      }
    }

    const lastMinutesOf = (id: number) => dataset.live.get(gw - 1)?.get(id)?.minutes ?? 0;
    const captainPool =
      (strategy.captainRequireLastMinutes ?? null) !== null && gw > 1
        ? finalXi.filter((id) => lastMinutesOf(id) >= (strategy.captainRequireLastMinutes as number))
        : finalXi;
    const captainFrom = captainPool.length > 0 ? captainPool : finalXi;
    // Recent ceiling, from matches strictly before this gameweek.
    const ceilingOf = (id: number): number => {
      const rows = (dataset.history.get(id) || []).filter((row) => Number(row.round) > 0 && Number(row.round) < gw);
      const recent = rows.slice(-5).map((row) => Number(row.total_points) || 0).sort((a, b) => b - a);
      return recent.length > 1 ? recent[1] : recent[0] || 0;
    };
    const ceilingWeight = strategy.captainCeilingWeight ?? 0;
    const captainScore = (id: number) =>
      (expected.get(id) || 0) * (POSITION_CAPTAIN_MULTIPLIER[positionOf.get(id) || 3] || 1) +
      ceilingWeight * ceilingOf(id);
    const captain = captainFrom.reduce((top, id) => (captainScore(id) > captainScore(top) ? id : top), captainFrom[0]);

    const actual = (id: number) => minutes.get(id)?.points || 0;
    for (const id of finalXi) gwPoints += actual(id);
    gwPoints += actual(captain);
    // Kept for the selection decomposition: how many points the chosen eleven
    // scored, how many the bench scored, and what the best legal eleven and the
    // best captain inside this same squad would have scored with hindsight.
    const xiPoints = finalXi.reduce((sum, id) => sum + actual(id), 0);
    const benchPointsBase = bench.reduce((sum, id) => sum + actual(id), 0);
    const bestInSquad = Math.max(...finalXi.map((id) => actual(id)));

    if (!usedChips.has("triple_captain") && chipThisGameweek === null) {
      const projectedCaptain =
        (expected.get(captain) || 0) * (POSITION_CAPTAIN_MULTIPLIER[positionOf.get(captain) || 3] || 1);
      const fixed = strategy.tripleCaptainGw === gw;
      const rule =
        chipWindowOpen &&
        fixturesThisGw(clubOf(captain)) &&
        strategy.tripleCaptainThreshold !== null &&
        strategy.tripleCaptainThreshold !== undefined &&
        projectedCaptain >= strategy.tripleCaptainThreshold;
      if (fixed || rule) {
        gwPoints += actual(captain);
        usedChips.add("triple_captain");
        chipThisGameweek = "triple_captain";
        chipsUsed.push({ chip: "triple_captain", gw, points: actual(captain) });
      }
    }

    if (!usedChips.has("bench_boost") && chipThisGameweek === null) {
      const benchProjection = bench.reduce((sum, id) => sum + (expected.get(id) || 0), 0);
      const fixed = strategy.benchBoostGw === gw;
      const rule =
        chipWindowOpen &&
        // The bench boost only pays if the bench actually plays: all fifteen
        // need a fixture in this gameweek.
        squad.every((id) => fixturesThisGw(clubOf(id))) &&
        strategy.benchBoostThreshold !== null &&
        strategy.benchBoostThreshold !== undefined &&
        benchProjection >= strategy.benchBoostThreshold;
      if (fixed || rule) {
        const benchPoints = bench.reduce((sum, id) => sum + actual(id), 0);
        gwPoints += benchPoints;
        usedChips.add("bench_boost");
        chipThisGameweek = "bench_boost";
        chipsUsed.push({ chip: "bench_boost", gw, points: benchPoints });
      }
    }

    if (strategy.positionCalibration) {
      for (const id of squad) {
        const position = positionOf.get(id) || 3;
        const totals = calibrationTotals.get(position) || { predicted: 0, actual: 0 };
        totals.predicted += baseExpected.get(id) || 0;
        totals.actual += actual(id);
        calibrationTotals.set(position, totals);
      }
    }

    cumulative += gwPoints;
    if (TRAIN.includes(gw)) trainPoints += gwPoints;
    if (HOLDOUT.includes(gw)) holdoutPoints += gwPoints;

    const oracleBest = bestXi(squad, new Map(squad.map((id) => [id, actual(id)])), positionOf);
    oracleTotal += oracleBest.value + Math.max(...oracleBest.xi.map((id) => actual(id)), 0);

    rows.push({
      gw,
      points: gwPoints,
      cumulative,
      captain: dataset.players.get(captain)?.name || String(captain),
      captainId: captain,
      xiIds: [...xi],
      benchIds: squad.filter((id) => !xi.includes(id)),
      xiPlayers: xi.map((id) => dataset.players.get(id)?.name || String(id)),
      captainPoints: actual(captain),
      xiPoints,
      benchPoints: benchPointsBase,
      bestInSquad,
      oracleXiPoints: oracleBest.value,
      oracleCaptainPoints: Math.max(...oracleBest.xi.map((id) => actual(id)), 0),
      captainExpected: (expected.get(captain) || 0) * (POSITION_CAPTAIN_MULTIPLIER[positionOf.get(captain) || 3] || 1),
    });

    freeTransfers = Math.min(maxFreeTransfers, freeTransfers + 1);
  }

  return {
    label,
    total: cumulative,
    trainPoints,
    holdoutPoints,
    oracleTotal,
    chipsUsed,
    rows,
    initialSquad: initialSquad.map((id) => `${dataset.players.get(id)?.name} (${round(priceOf(id) / 10)}m)`),
    transfers,
  };
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

async function main() {
  const cachePath = process.argv[2] || "/tmp/fpl_hist.json";
  const seeds = Math.max(1, Number(process.argv[3]) || 5);
  const dataset = await loadDataset(cachePath);

  if (process.argv.includes("--leakcheck")) {
    // Point-in-time check: the projection used before gameweek g must be identical
    // whether or not the results of g and later are in the dataset. Each gameweek
    // is compared against a copy of the data truncated at g-1, and a positive
    // control proves the comparison can detect a leak.
    const truncate = (cutoff: number): Dataset => {
      const history = new Map<number, Array<Record<string, any>>>();
      for (const [id, rows] of dataset.history) {
        history.set(
          id,
          rows.filter((row) => {
            const round = rowRound(row);
            return round !== null && round < cutoff;
          })
        );
      }
      return {
        players: dataset.players,
        priors: dataset.priors,
        fixturesByTeamGw: dataset.fixturesByTeamGw,
        live: dataset.live,
        history,
      };
    };
    const checks: Array<Record<string, any>> = [];
    for (let gw = 1; gw <= LAST_GW; gw += 1) {
      const shipped = blendExpected(dataset, gw, 0.7, false);
      const pointInTime = blendExpected(truncate(gw), gw, 0.7, false);
      let maxDiff = 0;
      for (const [id, value] of shipped) {
        maxDiff = Math.max(maxDiff, Math.abs(value - (pointInTime.get(id) ?? 0)));
      }
      checks.push({ gw, players: shipped.size, maxDifference: round(maxDiff), identical: maxDiff < 1e-9 });
    }
    // Positive control: deliberately reading the future must move the numbers.
    const leaked = blendExpected(dataset, 7, 0.7, false, 12);
    const honest = blendExpected(dataset, 7, 0.7, false, 7);
    let controlDiff = 0;
    for (const [id, value] of leaked) controlDiff = Math.max(controlDiff, Math.abs(value - (honest.get(id) ?? 0)));
    console.log(
      JSON.stringify(
        {
          mode: "leakcheck",
          checks,
          allIdentical: checks.every((check) => check.identical),
          positiveControlMaxDifference: round(controlDiff),
        },
        null,
        2
      )
    );
    return;
  }

  const history = await getJson(`${BASE}/entry/${ENTRY}/history/`);
  let realTrain = 0;
  let realHoldout = 0;
  for (const row of history.current || []) {
    const gw = Number(row.event);
    if (gw > LAST_GW) continue;
    const net = (Number(row.points) || 0) - (Number(row.event_transfers_cost) || 0);
    if (TRAIN.includes(gw)) realTrain += net;
    if (HOLDOUT.includes(gw)) realHoldout += net;
  }

  const base: Strategy = { weightPer90: 0.7 };
  const rules: Strategy = {
    ...base,
    tripleCaptainThreshold: 9,
    benchBoostThreshold: 12,
    wildcardGainThreshold: 12,
    wildcardEarliestGw: 4,
    freeHitThreshold: 4,
  };
  const sensitivity = process.argv.includes("--sensitivity");
  const sensitivityPart = Number(process.argv[process.argv.indexOf("--sensitivity") + 1]) || 0;
  const weightSweep = process.argv.includes("--weights");
  const sensitivitySets: Array<Array<{ label: string; strategy: Strategy }>> = [
    [7, 8, 9, 10, 11].map((value) => ({
      label: `TC threshold ${value}`,
      strategy: { ...rules, tripleCaptainThreshold: value },
    })),
    [9, 12, 15].map((value) => ({
      label: `BB threshold ${value}`,
      strategy: { ...rules, benchBoostThreshold: value },
    })),
    [8, 12, 16].map((value) => ({
      label: `WC gain threshold ${value}`,
      strategy: { ...rules, wildcardGainThreshold: value },
    })),
    [3, 4, 6].map((value) => ({
      label: `WC earliest GW ${value}`,
      strategy: { ...rules, wildcardEarliestGw: value },
    })),
  ];
  const variants: Array<{ label: string; strategy: Strategy }> = sensitivity
    ? sensitivitySets[sensitivityPart] ?? sensitivitySets.flat()
    : weightSweep
    ? [0.5, 0.6, 0.7, 0.8, 0.9, 1].map((weight) => ({
        label: `weight ${weight}`,
        strategy: { ...rules, weightPer90: weight },
      }))
    : [
    { label: "A no chips", strategy: { ...base } },
    { label: "B chips timed like his (TC GW3, WC GW6)", strategy: { ...base, tripleCaptainGw: 3, wildcardGw: 6 } },
    { label: "C like his + bench boost on rule", strategy: { ...base, tripleCaptainGw: 3, wildcardGw: 6, benchBoostThreshold: 12 } },
    { label: "D chips, manager decides", strategy: { ...rules } },
    { label: "E D + hits when worth it", strategy: { ...rules, hitThreshold: 4.5 } },
    { label: "F D + bank up to 2 free transfers", strategy: { ...rules, maxFreeTransfers: 2 } },
    { label: "G D + cheap bench (max 18.5m)", strategy: { ...rules, benchBudget: 185 } },
    { label: "H D + two premiums at 10m+", strategy: { ...rules, premiumMinPrice: 100, premiumMinCount: 2 } },
    { label: "I D + 3-gameweek transfer horizon", strategy: { ...rules, horizon: 3 } },
    { label: "J D + always 3-4-3", strategy: { ...rules, fixedFormation: [3, 4, 3] } },
  ];

  const report = variants.map((variant) => {
    const runs = Array.from({ length: seeds }, (_unused, index) => {
      setSeed(index + 1);
      return simulateSeason(dataset, variant.strategy, variant.label);
    });
    const totals = runs.map((run) => run.total);
    return {
      label: variant.label,
      total: round(mean(totals)),
      totalMin: Math.min(...totals),
      totalMax: Math.max(...totals),
      train: round(mean(runs.map((run) => run.trainPoints))),
      holdout: round(mean(runs.map((run) => run.holdoutPoints))),
      oracle: round(mean(runs.map((run) => run.oracleTotal))),
      chips: runs[0].chipsUsed,
      initialSquad: runs[0].initialSquad,
      perSeed: runs.map((run) => ({
        total: run.total,
        chips: run.chipsUsed.map((chip) => `${chip.chip}@${chip.gw}:${chip.points}`).join(" ") || "none",
      })),
      transfers: runs[0].transfers.length,
    };
  });

  console.log(
    JSON.stringify(
      {
        seeds,
        real: { train: realTrain, holdout: realHoldout, total: realTrain + realHoldout },
        results: report,
      },
      null,
      2
    )
  );
}

/** Retarget the simulator at another season's gameweek range. */
export function setSeasonWindow(lastGw: number, train: number[], holdout: number[]): void {
  LAST_GW = lastGw;
  TRAIN = train;
  HOLDOUT = holdout;
}

export function buildInitialSquadFor(dataset: Dataset, expected: Map<number, number>, positionOf: Map<number, number>): number[] {
  return buildInitialSquad(dataset, expected, positionOf);
}

if (process.argv[1] && process.argv[1].includes("simulate_v4")) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
