/**
 * Event-based expected points engine (v2 of the projection).
 *
 * Built from the methods these public write-ups describe, implemented only with
 * data the free FPL API gives us:
 *
 *  - team attack and defence ratings fitted on team-level expected goals
 *    derived from the player match histories, shrunk towards the league average
 *    while the sample is small, with a home-advantage term (FPL Toolkit's
 *    "Match context" section, FPL Analytics' double-Poisson team layer);
 *  - Poisson goals for each side, from which the clean-sheet probability and the
 *    expected goals-conceded deduction fall out;
 *  - player rates as a recency-weighted average with a four-match half-life,
 *    shrunk towards a prior worth three matches (FPL Toolkit's "Player rates");
 *  - minutes modelled separately from quality: a start probability, then the
 *    chance a start lasts 60 minutes (FPL Review's xMins, FPL Toolkit's "Minutes");
 *  - points assembled event by event under FPL's 2026/27 scoring rules,
 *    including the 60-minute appearance point and the goals-conceded deduction.
 *
 * What is deliberately not copied, because the data is not free or the method is
 * proprietary: bookmaker expected goals and anytime-scorer prices, press
 * conference parsing, elite-manager ownership, bonus tables fitted on last
 * season's match events, and any machine-learned ensemble. See the README.
 */

export const XP_ENGINE_VERSION = "xp-engine.v1";

const HALF_LIFE_MATCHES = 4;
const PRIOR_MATCHES = 3;
const PRIOR_TEAM_MATCHES = 4;

export interface MatchSample {
  round: number;
  minutes: number;
  starts: number;
  xg: number;
  xa: number;
  goals: number;
  assists: number;
  bonus: number;
  saves: number;
  clean_sheets: number;
  goals_conceded: number;
  defensive_contribution: number;
  yellow_cards: number;
  red_cards: number;
}

export interface PriorRates {
  xg90: number;
  xa90: number;
  startShare: number;
  bonus90: number;
  saves90: number;
  dc90: number;
}

export interface TeamRatings {
  attack: Map<number, number>;
  defence: Map<number, number>;
  homeAdvantage: number;
  leagueAverageGoals: number;
}

export interface TeamMatchSample {
  team: number;
  opponent: number;
  wasHome: boolean;
  xgFor: number;
  xgAgainst: number;
  goalsFor: number;
  goalsAgainst: number;
  round: number;
}

function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low;
  return Math.max(low, Math.min(high, value));
}

export function poissonPmf(k: number, lambda: number): number {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  let logP = -lambda + k * Math.log(lambda);
  for (let i = 2; i <= k; i += 1) logP -= Math.log(i);
  return Math.exp(logP);
}

export function cleanSheetProbability(lambda: number): number {
  return clamp(poissonPmf(0, lambda), 0, 1);
}

/** Expected floor(goals conceded / 2), the FPL deduction for keepers and defenders. */
export function expectedConcededDeduction(lambda: number): number {
  let total = 0;
  for (let k = 0; k <= 15; k += 1) {
    total += Math.floor(k / 2) * poissonPmf(k, lambda);
  }
  return total;
}

export function buildTeamRatings(samples: TeamMatchSample[]): TeamRatings {
  const attack = new Map<number, number>();
  const defence = new Map<number, number>();
  if (samples.length === 0) {
    return { attack, defence, homeAdvantage: 1.1, leagueAverageGoals: 1.4 };
  }

  let totalGoals = 0;
  let homeGoals = 0;
  let awayGoals = 0;
  let homeMatches = 0;
  let awayMatches = 0;
  for (const sample of samples) {
    totalGoals += sample.xgFor;
    if (sample.wasHome) {
      homeGoals += sample.xgFor;
      homeMatches += 1;
    } else {
      awayGoals += sample.xgFor;
      awayMatches += 1;
    }
  }
  const leagueAverageGoals = clamp(totalGoals / samples.length, 0.6, 2.6);
  const homeAverage = homeMatches > 0 ? homeGoals / homeMatches : leagueAverageGoals;
  const awayAverage = awayMatches > 0 ? awayGoals / awayMatches : leagueAverageGoals;
  const homeAdvantage = clamp(Math.sqrt(homeAverage / Math.max(awayAverage, 0.3)), 1, 1.35);

  const byTeam = new Map<number, { forSum: number; againstSum: number; matches: number }>();
  for (const sample of samples) {
    const row = byTeam.get(sample.team) || { forSum: 0, againstSum: 0, matches: 0 };
    row.forSum += sample.xgFor;
    row.againstSum += sample.xgAgainst;
    row.matches += 1;
    byTeam.set(sample.team, row);
  }

  for (const [team, row] of byTeam) {
    const shrunkFor = (row.forSum + PRIOR_TEAM_MATCHES * leagueAverageGoals) / (row.matches + PRIOR_TEAM_MATCHES);
    const shrunkAgainst = (row.againstSum + PRIOR_TEAM_MATCHES * leagueAverageGoals) / (row.matches + PRIOR_TEAM_MATCHES);
    attack.set(team, clamp(shrunkFor / leagueAverageGoals, 0.45, 2.2));
    defence.set(team, clamp(shrunkAgainst / leagueAverageGoals, 0.45, 2.2));
  }

  return { attack, defence, homeAdvantage, leagueAverageGoals };
}

export function expectedGoalsForFixture(
  homeTeam: number,
  awayTeam: number,
  ratings: TeamRatings
): { home: number; away: number } {
  const attackHome = ratings.attack.get(homeTeam) ?? 1;
  const attackAway = ratings.attack.get(awayTeam) ?? 1;
  const defenceHome = ratings.defence.get(homeTeam) ?? 1;
  const defenceAway = ratings.defence.get(awayTeam) ?? 1;
  const home = clamp(ratings.leagueAverageGoals * attackHome * defenceAway * ratings.homeAdvantage, 0.2, 4.5);
  const away = clamp((ratings.leagueAverageGoals * attackAway * defenceHome) / ratings.homeAdvantage, 0.2, 4.5);
  return { home, away };
}

/** Recency-weighted per-90 rate, shrunk towards a prior worth three matches. */
export function shrunkRate(samples: MatchSample[], pick: (sample: MatchSample) => number, prior: number): number {
  let weightedTotal = 0;
  let weightedMinutes = 0;
  samples.forEach((sample, index) => {
    const matchesAgo = samples.length - index;
    const weight = Math.pow(0.5, matchesAgo / HALF_LIFE_MATCHES);
    weightedTotal += weight * pick(sample);
    weightedMinutes += (weight * sample.minutes) / 90;
  });
  return (weightedTotal + PRIOR_MATCHES * prior) / (weightedMinutes + PRIOR_MATCHES);
}

export function shrunkStartShare(samples: MatchSample[], prior: number): number {
  let weightedStarts = 0;
  let weightedMatches = 0;
  samples.forEach((sample, index) => {
    const matchesAgo = samples.length - index;
    const weight = Math.pow(0.5, matchesAgo / HALF_LIFE_MATCHES);
    weightedStarts += weight * sample.starts;
    weightedMatches += weight;
  });
  return clamp((weightedStarts + PRIOR_MATCHES * prior) / (weightedMatches + PRIOR_MATCHES), 0, 1);
}

export function rateFromMatches(samples: MatchSample[], prior: PriorRates): {
  xg90: number;
  xa90: number;
  bonus90: number;
  saves90: number;
  dc90: number;
  startShare: number;
  p60GivenStart: number;
  pCameo: number;
} {
  const startShare = shrunkStartShare(samples, prior.startShare);
  const starts = samples.filter((sample) => sample.starts === 1);
  const p60GivenStart =
    starts.length === 0 ? 0.82 : clamp(starts.filter((sample) => sample.minutes >= 60).length / starts.length, 0.4, 0.98);
  const cameos = samples.filter((sample) => sample.starts === 0 && sample.minutes > 0);
  const pCameo = samples.length === 0 ? 0.15 : clamp(cameos.length / samples.length, 0, 0.5);
  return {
    xg90: shrunkRate(samples, (sample) => sample.xg, prior.xg90),
    xa90: shrunkRate(samples, (sample) => sample.xa, prior.xa90),
    bonus90: shrunkRate(samples, (sample) => sample.bonus, prior.bonus90),
    saves90: shrunkRate(samples, (sample) => sample.saves, prior.saves90),
    dc90: shrunkRate(samples, (sample) => sample.defensive_contribution, prior.dc90),
    startShare,
    p60GivenStart,
    pCameo,
  };
}

export interface PlayerFixtureProjection {
  expected_points: number;
  probability_start: number;
  probability_60: number;
  expected_goals: number;
  expected_assists: number;
  expected_conceded: number;
}

export interface ProjectOptions {
  position: number;
  rates: ReturnType<typeof rateFromMatches>;
  /** Expected goals for his team and for the opponent in this fixture. */
  goalsFor: number;
  goalsAgainst: number;
  /**
   * The team's own expected goals per match (its attack rating times the league
   * average). A player's rate is scaled by the fixture's expected goals relative
   * to this, which is how FPL Toolkit describes sharing out the team's goals.
   */
  teamGoalsPerMatch: number;
}

const GOAL_POINTS: Record<number, number> = { 1: 6, 2: 6, 3: 5, 4: 4 };
const CLEAN_SHEET_POINTS: Record<number, number> = { 1: 4, 2: 4, 3: 1, 4: 0 };

export function projectPlayerFixture(options: ProjectOptions): PlayerFixtureProjection {
  const { position, rates, goalsFor, goalsAgainst } = options;
  const probabilityStart = rates.startShare;
  const probability60 = probabilityStart * rates.p60GivenStart;
  const appearance = probability60 + (1 - probabilityStart) * rates.pCameo * 0.35;
  const minutesFraction = probability60 * 1 + (1 - probabilityStart) * rates.pCameo * 0.25;

  // The share must be of the team's total output at the same minutes weighting,
  // otherwise a starter's share is diluted by the whole squad's rates.
  // The player's own per-90 rate, scaled by how much better or worse this fixture
  // is than his team's average match.
  const fixtureScale = clamp(goalsFor / Math.max(options.teamGoalsPerMatch, 0.4), 0.2, 2.5);
  const expectedGoals = rates.xg90 * minutesFraction * fixtureScale;
  const expectedAssists = rates.xa90 * minutesFraction * fixtureScale;

  const goalPoints = GOAL_POINTS[position] ?? 5;
  const cleanSheetPoints = CLEAN_SHEET_POINTS[position] ?? 0;
  const cleanSheet = cleanSheetProbability(goalsAgainst);
  const conceded = position === 1 || position === 2 ? expectedConcededDeduction(goalsAgainst) * minutesFraction : 0;
  const saves = position === 1 ? (rates.saves90 * minutesFraction) / 3 : 0;
  const bonus = rates.bonus90 * probability60;
  const defensive = rates.dc90 * probability60;
  const cards = -0.1 * minutesFraction;

  const expected =
    2 * appearance +
    expectedGoals * goalPoints +
    expectedAssists * 3 +
    cleanSheetPoints * cleanSheet * minutesFraction +
    saves +
    bonus +
    defensive -
    conceded +
    cards;

  return {
    expected_points: Math.round(expected * 1000) / 1000,
    probability_start: Math.round(probabilityStart * 1000) / 1000,
    probability_60: Math.round(probability60 * 1000) / 1000,
    expected_goals: Math.round(expectedGoals * 1000) / 1000,
    expected_assists: Math.round(expectedAssists * 1000) / 1000,
    expected_conceded: Math.round(conceded * 1000) / 1000,
  };
}

/** Position and price band prior, used when a player has no history at all. */
export function bandPrior(position: number, priceTenths: number): PriorRates {
  const millions = priceTenths / 10;
  const premium = millions >= 8.5;
  const midprice = millions >= 6;
  return {
    xg90: position === 4 ? (premium ? 0.5 : midprice ? 0.28 : 0.16) : position === 3 ? (premium ? 0.25 : midprice ? 0.14 : 0.08) : 0.04,
    xa90: position === 4 ? (premium ? 0.18 : 0.12) : position === 3 ? (premium ? 0.24 : 0.14) : 0.08,
    startShare: premium ? 0.8 : midprice ? 0.6 : 0.4,
    bonus90: premium ? 0.25 : midprice ? 0.12 : 0.05,
    saves90: position === 1 ? 2.6 : 0,
    dc90: position === 1 ? 0 : 0.25,
  };
}

/** Prior from last season's aggregate, discounted for a change of club. */
export function seasonPrior(
  position: number,
  priceTenths: number,
  lastSeason: { minutes: number; xg: number; xa: number; bonus: number; saves: number; starts: number; dc: number; matches: number } | null
): PriorRates {
  const fallback = bandPrior(position, priceTenths);
  if (!lastSeason || lastSeason.minutes < 450) return fallback;
  const nineties = lastSeason.minutes / 90;
  // A rate from a handful of minutes is not a rate. Shrink last season's numbers
  // toward the price-band prior by how much evidence there is, otherwise a
  // fringe player with three good cameos looks like a starter and the squad
  // builder fills up on players who never play.
  const reliability = clamp(lastSeason.minutes / 900, 0, 1);
  const blend = (observed: number, prior: number): number => reliability * observed + (1 - reliability) * prior;
  const startShare = blend(
    lastSeason.matches > 0 ? clamp(lastSeason.starts / lastSeason.matches, 0.05, 1) : fallback.startShare,
    fallback.startShare
  );
  return {
    xg90: blend(lastSeason.xg / Math.max(nineties, 1), fallback.xg90),
    xa90: blend(lastSeason.xa / Math.max(nineties, 1), fallback.xa90),
    startShare,
    bonus90: blend(lastSeason.bonus / Math.max(nineties, 1), fallback.bonus90),
    saves90: blend(lastSeason.saves / Math.max(nineties, 1), fallback.saves90),
    dc90: blend(lastSeason.dc / Math.max(nineties, 1), fallback.dc90),
  };
}
