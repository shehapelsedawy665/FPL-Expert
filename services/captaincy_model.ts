/**
 * Captaincy model.
 *
 * The plain projection ranks players by average points. That is the right thing
 * for a shortlist and the wrong thing for a captain: the armband pays for the
 * ceiling, not the average, so a steady 4-point defender can out-rank a striker
 * who alternates 2 and 14.
 *
 * This module scores a captain candidate from per-90 rates (expected goals,
 * expected assists, bonus), minutes security (how often he actually starts),
 * clean-sheet rate for defenders and keepers, saves, and the fixture he faces
 * (difficulty, home or away). The score is expected points plus a tunable
 * weight on attacking upside, so the armband leans towards players who can
 * produce a big gameweek.
 *
 * Weights in DEFAULT_CAPTAIN_WEIGHTS were tuned on gameweeks 4 to 7 of 2026/27
 * and checked on the held-out gameweeks 8 to 11 (see scripts/captaincy_tuning.ts).
 * Honest result of that check: the model beat the old projection on both windows
 * (captain points 27 vs 20 on the training gameweeks, 14 vs 13 held out), but the
 * ceiling tilt itself is inside the noise - the untitled expected-points version
 * scored 17 held out. Most of the gain comes from the per-90 expected-goals and
 * expected-assists inputs and the fixture context, not from the tilt.
 * All inputs are plain numbers, so the same function serves the live app
 * (season-to-date aggregates from the bootstrap) and the walk-forward backtest
 * (aggregates rebuilt from match history up to the previous gameweek).
 */

export const CAPTAINCY_MODEL_VERSION = "captaincy.v1";

export interface CaptainAggregate {
  position: number;
  matches: number;
  appearances: number;
  starts: number;
  minutes: number;
  goals: number;
  assists: number;
  xg: number;
  xa: number;
  bonus: number;
  saves: number;
  clean_sheets: number;
  goals_conceded: number;
  yellow_cards: number;
  red_cards: number;
  /** Expected goal involvement per 90 over the last few matches, when known. */
  recent_xg90?: number;
  recent_xa90?: number;
}

export interface FixtureContext {
  difficulty: number;
  is_home: boolean;
}

export interface CaptainWeights {
  /** Weight on attacking upside (expected goal involvement per 90) on top of expected points. */
  ceiling: number;
  /** Extra attacking multiplier when the fixture is at home. */
  home_bonus: number;
  /** How strongly fixture difficulty moves the attacking expectation. */
  attack_scale: number;
  /** Candidates below this start rate are treated as rotation risks. */
  min_start_rate: number;
  /** Multiplier applied to rotation risks instead of dropping them entirely. */
  rotation_discount: number;
  /** How much of the attacking rate comes from recent matches instead of the season. */
  recent_weight: number;
  /**
   * Captaincy preference by position. The armband pays for ceiling, and a
   * defender's points come from clean sheets and bonus, which cap out lower than
   * a striker's. This keeps a steady defender from winning the armband unless he
   * is clearly ahead on expected points.
   */
  position_multiplier: Record<number, number>;
}

export const DEFAULT_CAPTAIN_WEIGHTS: CaptainWeights = {
  ceiling: 2,
  home_bonus: 0.05,
  attack_scale: 0.08,
  min_start_rate: 0.4,
  rotation_discount: 0.7,
  recent_weight: 0,
  position_multiplier: { 1: 0.7, 2: 0.85, 3: 1, 4: 1.05 },
};

export interface CaptainProjection {
  expected_points: number;
  ceiling: number;
  captain_score: number;
  probability_start: number;
  rotation_risk: boolean;
}

const GOAL_POINTS: Record<number, number> = { 1: 6, 2: 6, 3: 5, 4: 4 };
const CLEAN_SHEET_POINTS: Record<number, number> = { 1: 4, 2: 4, 3: 1, 4: 0 };

function clamp(value: number, low: number, high: number): number {
  if (Number.isNaN(value)) return low;
  return Math.max(low, Math.min(high, value));
}

function per90(total: number, minutes: number): number {
  if (minutes <= 0) return 0;
  return (total / minutes) * 90;
}

export function emptyAggregate(position: number): CaptainAggregate {
  return {
    position,
    matches: 0,
    appearances: 0,
    starts: 0,
    minutes: 0,
    goals: 0,
    assists: 0,
    xg: 0,
    xa: 0,
    bonus: 0,
    saves: 0,
    clean_sheets: 0,
    goals_conceded: 0,
    yellow_cards: 0,
    red_cards: 0,
  };
}

/**
 * Season-to-date aggregate from a bootstrap element (live app path).
 * `finishedGameweeks` is how many gameweeks have been played, so minutes can be
 * turned into an appearance count and a start rate.
 */
export function aggregateFromElement(
  element: Record<string, any>,
  finishedGameweeks: number
): CaptainAggregate {
  const number = (value: any): number => {
    const parsed = typeof value === "string" ? parseFloat(value) : Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const minutes = number(element.minutes);
  const matches = Math.max(1, finishedGameweeks);
  const appearances = Math.min(matches, Math.round(minutes / 70));
  return {
    position: number(element.element_type) || 3,
    matches,
    appearances,
    starts: Math.min(matches, number(element.starts) || appearances),
    minutes,
    goals: number(element.goals_scored),
    assists: number(element.assists),
    xg: number(element.expected_goals),
    xa: number(element.expected_assists),
    bonus: number(element.bonus),
    saves: number(element.saves),
    clean_sheets: number(element.clean_sheets),
    goals_conceded: number(element.goals_conceded),
    yellow_cards: number(element.yellow_cards),
    red_cards: number(element.red_cards),
  };
}

/** Aggregate rebuilt from per-match history rows (backtest path). */
export function aggregateFromHistory(
  position: number,
  rows: Array<Record<string, any>>,
  matchesAvailable: number
): CaptainAggregate {
  const aggregate = emptyAggregate(position);
  aggregate.matches = Math.max(matchesAvailable, rows.length);
  for (const row of rows) {
    const minutes = Number(row.minutes) || 0;
    if (minutes > 0) aggregate.appearances += 1;
    if (Number(row.starts) === 1) aggregate.starts += 1;
    aggregate.minutes += minutes;
    aggregate.goals += Number(row.goals_scored) || 0;
    aggregate.assists += Number(row.assists) || 0;
    aggregate.xg += parseFloat(String(row.expected_goals ?? "0")) || 0;
    aggregate.xa += parseFloat(String(row.expected_assists ?? "0")) || 0;
    aggregate.bonus += Number(row.bonus) || 0;
    aggregate.saves += Number(row.saves) || 0;
    aggregate.clean_sheets += Number(row.clean_sheets) || 0;
    aggregate.goals_conceded += Number(row.goals_conceded) || 0;
    aggregate.yellow_cards += Number(row.yellow_cards) || 0;
    aggregate.red_cards += Number(row.red_cards) || 0;
  }
  return aggregate;
}

function fixtureMultipliers(fixture: FixtureContext, weights: CaptainWeights): { attack: number; defence: number } {
  const difficulty = Number.isFinite(fixture.difficulty) ? fixture.difficulty : 3;
  const home = fixture.is_home ? 1 : 0;
  const attack = 1 + (3 - difficulty) * weights.attack_scale + home * weights.home_bonus;
  const defence = 1 + (3 - difficulty) * 0.1 + home * 0.05;
  return { attack: Math.max(0.5, attack), defence: Math.max(0.4, defence) };
}

export function projectCaptainCandidate(
  aggregate: CaptainAggregate,
  fixtures: FixtureContext[],
  weights: CaptainWeights = DEFAULT_CAPTAIN_WEIGHTS
): CaptainProjection {
  const matches = Math.max(aggregate.matches, aggregate.appearances, 1);
  const startRate = clamp(aggregate.starts / matches, 0, 1);
  const playRate = clamp(aggregate.appearances / matches, 0, 1);
  const probabilityStart = clamp(startRate * 0.75 + playRate * 0.25, 0, 1);
  const rotationRisk = startRate < weights.min_start_rate;

  const minutes = aggregate.minutes;
  const recentWeight = clamp(weights.recent_weight, 0, 1);
  const seasonXg90 = per90(aggregate.xg, minutes);
  const seasonXa90 = per90(aggregate.xa, minutes);
  const xg90 = seasonXg90 * (1 - recentWeight) + (aggregate.recent_xg90 ?? seasonXg90) * recentWeight;
  const xa90 = seasonXa90 * (1 - recentWeight) + (aggregate.recent_xa90 ?? seasonXa90) * recentWeight;
  const bonus90 = per90(aggregate.bonus, minutes);
  const saves90 = per90(aggregate.saves, minutes);
  const conceded90 = per90(aggregate.goals_conceded, minutes);
  const goals90 = per90(aggregate.goals, minutes);
  const assists90 = per90(aggregate.assists, minutes);
  const csRate = clamp(aggregate.clean_sheets / Math.max(aggregate.appearances, 1), 0, 1);

  const goalPoints = GOAL_POINTS[aggregate.position] ?? 5;
  const csPoints = CLEAN_SHEET_POINTS[aggregate.position] ?? 0;

  let expected = 0;
  let ceiling = 0;
  const list = fixtures.length > 0 ? fixtures : [{ difficulty: 3, is_home: true }];
  for (const fixture of list) {
    const { attack, defence } = fixtureMultipliers(fixture, weights);
    const appearance = 2 * probabilityStart;
    const goals = (xg90 * attack * goalPoints + goals90 * attack * 0.35 * (goalPoints - 2)) * probabilityStart;
    const assists = (xa90 * attack * 3 + assists90 * attack * 0.35) * probabilityStart;
    const cleanSheet = csPoints * clamp(csRate * defence, 0, 0.85) * probabilityStart;
    const saves = aggregate.position === 1 ? (saves90 / 3) * probabilityStart : 0;
    const conceded = aggregate.position === 1 || aggregate.position === 2 ? -(conceded90 / 2) * probabilityStart : 0;
    const bonus = bonus90 * probabilityStart;
    const cards = -0.12 * probabilityStart;
    expected += appearance + goals + assists + cleanSheet + saves + conceded + bonus + cards;

    const involvement = (xg90 + xa90) * attack;
    ceiling += involvement * goalPoints * probabilityStart + bonus90 * 0.5;
  }

  const discount = rotationRisk ? weights.rotation_discount : 1;
  const positionMultiplier = weights.position_multiplier?.[aggregate.position] ?? 1;
  const captainScore = (expected + weights.ceiling * ceiling) * discount * positionMultiplier;

  return {
    expected_points: Math.round(expected * 1000) / 1000,
    ceiling: Math.round(ceiling * 1000) / 1000,
    captain_score: Math.round(captainScore * 1000) / 1000,
    probability_start: Math.round(probabilityStart * 1000) / 1000,
    rotation_risk: rotationRisk,
  };
}

export interface CaptainCandidate<T> {
  id: number;
  meta: T;
  aggregate: CaptainAggregate;
  fixtures: FixtureContext[];
}

export interface CaptainChoice<T> {
  captain: CaptainCandidate<T> | null;
  vice_captain: CaptainCandidate<T> | null;
  projection: CaptainProjection | null;
}

export function chooseCaptain<T>(
  candidates: CaptainCandidate<T>[],
  weights: CaptainWeights = DEFAULT_CAPTAIN_WEIGHTS
): CaptainChoice<T> {
  const scored = candidates
    .map((candidate) => ({
      candidate,
      projection: projectCaptainCandidate(candidate.aggregate, candidate.fixtures, weights),
    }))
    .sort((a, b) => {
      const diff = b.projection.captain_score - a.projection.captain_score;
      if (Math.abs(diff) > 1e-9) return diff;
      return a.candidate.id - b.candidate.id;
    });
  return {
    captain: scored[0]?.candidate || null,
    vice_captain: scored[1]?.candidate || null,
    projection: scored[0]?.projection || null,
  };
}
