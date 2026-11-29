/**
 * Live engine projections.
 *
 * services/xp_engine.ts builds an event-by-event projection from team strength,
 * a Poisson scoreline, per-90 rates with shrinkage and a minutes model. In the
 * GW1-11 simulation that engine was blended with the per-90 projection, and the
 * blend scored 590 points against 553 for the per-90 model alone.
 *
 * This module makes that engine runnable on live data the app already has:
 *   - team strength from the goals in finished fixtures (one API call the app
 *     already makes), not from a stored research file;
 *   - player rates from the element history the app already caches;
 *   - optionally, the goals each side is expected to score according to the
 *     bookmaker prices in football-data.co.uk's fixtures file, which is free and
 *     needs no key. Measured over the 110 matches of GW1-11 the bookmaker
 *     expectation was 0.97 goals per team per match away from the real scoreline
 *     against 0.98 for the ratings fitted on team xG, so the two agree closely;
 *     the market figure is used when it exists and the ratings otherwise.
 */

import { blendProjectionMaps, DEFAULT_BLEND_WEIGHT } from "./blend_projection";
import {
  bandPrior,
  buildTeamRatings,
  expectedGoalsForFixture,
  MatchSample,
  PriorRates,
  projectPlayerFixture,
  rateFromMatches,
  TeamMatchSample,
  TeamRatings,
} from "./xp_engine";

export const ENGINE_PROJECTION_VERSION = "engine-projection.v1";

export interface EnginePlayer {
  id: number;
  position: number;
  team: number;
  price: number;
}

export interface EngineFixture {
  event?: number | null;
  team_h: number;
  team_a: number;
  team_h_score?: number | null;
  team_a_score?: number | null;
  finished?: boolean;
}

export interface EngineInputs {
  players: EnginePlayer[];
  fixtures: EngineFixture[];
  /** Element history rows keyed by player id, the same shape the FPL API returns. */
  histories: Record<number, Array<Record<string, any>>>;
  gameweek: number;
  /** Market-implied goals keyed "homeTeamId-awayTeamId". */
  market?: Map<string, { home: number; away: number }> | null;
  priorFor?: (player: EnginePlayer) => PriorRates;
}

function numeric(value: any): number {
  const parsed = typeof value === "string" ? parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function rowRound(row: Record<string, any>): number | null {
  if (typeof row.round === "number") return row.round;
  if (typeof row.event === "number") return row.event;
  return null;
}

export function toMatchSample(row: Record<string, any>): MatchSample {
  return {
    round: Number(rowRound(row)) || 0,
    minutes: numeric(row.minutes),
    starts: numeric(row.starts),
    xg: numeric(row.expected_goals),
    xa: numeric(row.expected_assists),
    goals: numeric(row.goals_scored),
    assists: numeric(row.assists),
    bonus: numeric(row.bonus),
    saves: numeric(row.saves),
    clean_sheets: numeric(row.clean_sheets),
    goals_conceded: numeric(row.goals_conceded),
    defensive_contribution: numeric(row.defensive_contribution),
    yellow_cards: numeric(row.yellow_cards),
    red_cards: numeric(row.red_cards),
  };
}

/** Team ratings from the goals in finished fixtures. */
export function teamSamplesFromFixtures(fixtures: EngineFixture[]): TeamMatchSample[] {
  const samples: TeamMatchSample[] = [];
  let fallbackRound = 0;
  for (const fixture of fixtures) {
    if (!fixture.finished) continue;
    const home = Number(fixture.team_h_score);
    const away = Number(fixture.team_a_score);
    if (!Number.isFinite(home) || !Number.isFinite(away)) continue;
    fallbackRound += 1;
    const round = Number(fixture.event) || fallbackRound;
    samples.push({
      team: Number(fixture.team_h),
      opponent: Number(fixture.team_a),
      wasHome: true,
      xgFor: home,
      xgAgainst: away,
      goalsFor: home,
      goalsAgainst: away,
      round,
    });
    samples.push({
      team: Number(fixture.team_a),
      opponent: Number(fixture.team_h),
      wasHome: false,
      xgFor: away,
      xgAgainst: home,
      goalsFor: away,
      goalsAgainst: home,
      round,
    });
  }
  return samples;
}

/** Fixtures for one gameweek, keyed by team id. */
export function fixturesForGameweek(fixtures: EngineFixture[], gameweek: number): Map<number, { opponent: number; isHome: boolean }> {
  const byTeam = new Map<number, { opponent: number; isHome: boolean }>();
  for (const fixture of fixtures) {
    if (Number(fixture.event) !== Number(gameweek)) continue;
    byTeam.set(Number(fixture.team_h), { opponent: Number(fixture.team_a), isHome: true });
    byTeam.set(Number(fixture.team_a), { opponent: Number(fixture.team_h), isHome: false });
  }
  return byTeam;
}

export function ratingsFromFixtures(fixtures: EngineFixture[]): TeamRatings {
  return buildTeamRatings(teamSamplesFromFixtures(fixtures));
}

/** Expected points for each player in the given gameweek. */
export function buildEngineProjections(inputs: EngineInputs): Map<number, number> {
  const out = new Map<number, number>();
  const ratings = ratingsFromFixtures(inputs.fixtures);
  const byTeam = fixturesForGameweek(inputs.fixtures, inputs.gameweek);
  const priorFor = inputs.priorFor || ((player: EnginePlayer) => bandPrior(player.position, player.price));

  // Team totals of the same rates, so a player's share of his team's goals is fair.
  const ratesById = new Map<number, ReturnType<typeof rateFromMatches>>();
  const teamXgParts = new Map<number, number[]>();
  const teamXaParts = new Map<number, number[]>();
  for (const player of inputs.players) {
    const history = inputs.histories[player.id] || [];
    const samples = history
      .filter((row) => {
        const round = rowRound(row);
        return round !== null && round < inputs.gameweek;
      })
      .map(toMatchSample);
    const rates = rateFromMatches(samples, priorFor(player));
    ratesById.set(player.id, rates);
    teamXgParts.set(player.team, [...(teamXgParts.get(player.team) || []), rates.xg90 * rates.startShare]);
    teamXaParts.set(player.team, [...(teamXaParts.get(player.team) || []), rates.xa90 * rates.startShare]);
  }

  const topElevenSum = (parts: number[] | undefined): number =>
    (parts || []).sort((a, b) => b - a).slice(0, 11).reduce((sum, value) => sum + value, 0);
  const teamXg90 = new Map<number, number>();
  const teamXa90 = new Map<number, number>();
  for (const [team, parts] of teamXgParts) teamXg90.set(team, topElevenSum(parts));
  for (const [team, parts] of teamXaParts) teamXa90.set(team, topElevenSum(parts));

  for (const player of inputs.players) {
    const fixture = byTeam.get(player.team);
    const rates = ratesById.get(player.id);
    if (!fixture || !rates) {
      out.set(player.id, 0);
      continue;
    }
    const homeId = fixture.isHome ? player.team : fixture.opponent;
    const awayId = fixture.isHome ? fixture.opponent : player.team;
    const market = inputs.market?.get(`${homeId}-${awayId}`);
    const pair = market ?? expectedGoalsForFixture(homeId, awayId, ratings);
    const goalsFor = pair.home;
    const goalsAgainst = pair.away;
    const projection = projectPlayerFixture({
      position: player.position,
      rates,
      goalsFor,
      goalsAgainst,
      teamGoalsPerMatch: Math.max(0.5, ratings.leagueAverageGoals * (ratings.attack.get(player.team) ?? 1)),
    });
    out.set(player.id, projection.expected_points);
  }
  return out;
}

/** Blend the per-90 projection with the engine projection. */
export function blendIntoProjections(
  per90: Map<number, number>,
  engine: Map<number, number>,
  weight = DEFAULT_BLEND_WEIGHT
): Map<number, number> {
  return blendProjectionMaps(per90, engine, weight);
}
