/**
 * Points distribution: floor, ceiling, P(10+) and P(<=2).
 *
 * A single expected-points number hides the thing a captain decision is actually
 * about. Two players can both project 5 points, one by scoring 2, 5 and 8 and the
 * other by scoring 5 every week, and the armband wants the first one.
 *
 * The distribution is built from the player's own recent matches, point in time:
 * every outcome is a score he actually produced in his last N matches, weighted
 * by how recent it is. Matches he did not play are part of the sample (they are
 * the blank outcome), so a player who is regularly benched carries that risk in
 * his distribution instead of hiding it inside an average.
 *
 * When there is not enough history the player falls back to a positional prior
 * supplied by the caller, and the basis is reported so a suggestion can say which
 * one it used.
 */

export const POINTS_DISTRIBUTION_VERSION = "points-distribution.v1";

export const DEFAULT_LOOKBACK = 8;
export const DEFAULT_MIN_MATCHES = 3;
export const DEFAULT_DECAY = 0.85;

export type DistributionBasis = "player" | "position_prior" | "none";

export interface PointsOutcome {
  points: number;
  probability: number;
}

export interface PointsDistribution {
  outcomes: PointsOutcome[];
  expected: number;
  /** Probability of scoring 10 or more, which is what a captain is paid for. */
  p10plus: number;
  /** Probability of scoring 2 or less: the blank a captain must not have. */
  pleq2: number;
  /** 10th and 90th percentiles of the same distribution. */
  floor: number;
  ceiling: number;
  matches: number;
  basis: DistributionBasis;
}

export interface DistributionInputs {
  history: Array<Record<string, any>>;
  gw: number;
  lookback?: number;
  minMatches?: number;
  decay?: number;
  /** Positional fallback, used when the player's own sample is too small. */
  prior?: PointsOutcome[] | null;
  /**
   * Replace the distribution's centre with this value, keeping its shape.
   *
   * The player's own matches carry the spread - how often he returns, how often
   * he blanks - but their mean is a noisy estimate of how good the fixture is.
   * Anchoring the shape on the fitted projection keeps the spread and uses the
   * better estimate of the level.
   */
  meanAnchor?: number | null;
  /**
   * How much of the positional prior to mix into a player's own sample. An
   * empirical distribution can assign zero probability to an outcome that simply
   * has not happened yet in eight matches (Haaland never blanking in the sample
   * reads as a 0% chance of a blank), so a little prior mass keeps the tail
   * honest.
   */
  priorWeight?: number;
}

function quantile(outcomes: PointsOutcome[], target: number): number {
  const sorted = [...outcomes].sort((a, b) => a.points - b.points);
  let cumulative = 0;
  for (const outcome of sorted) {
    cumulative += outcome.probability;
    if (cumulative >= target - 1e-9) return outcome.points;
  }
  return sorted.length > 0 ? sorted[sorted.length - 1].points : 0;
}

function summarise(
  outcomes: PointsOutcome[],
  matches: number,
  basis: DistributionBasis
): PointsDistribution {
  const total = outcomes.reduce((sum, outcome) => sum + outcome.probability, 0) || 1;
  const normalised = outcomes.map((outcome) => ({ points: outcome.points, probability: outcome.probability / total }));
  const expected = normalised.reduce((sum, outcome) => sum + outcome.points * outcome.probability, 0);
  const p10plus = normalised
    .filter((outcome) => outcome.points >= 10)
    .reduce((sum, outcome) => sum + outcome.probability, 0);
  const pleq2 = normalised
    .filter((outcome) => outcome.points <= 2)
    .reduce((sum, outcome) => sum + outcome.probability, 0);
  return {
    outcomes: normalised,
    expected: Math.round(expected * 1000) / 1000,
    p10plus: Math.round(p10plus * 10000) / 10000,
    pleq2: Math.round(pleq2 * 10000) / 10000,
    floor: quantile(normalised, 0.1),
    ceiling: quantile(normalised, 0.9),
    matches,
    basis,
  };
}

/**
 * Build the distribution for one player before gameweek `gw`. Only rows with a
 * round strictly before `gw` are read.
 */
export function buildPointsDistribution(inputs: DistributionInputs): PointsDistribution {
  const lookback = Math.max(1, inputs.lookback ?? DEFAULT_LOOKBACK);
  const minMatches = Math.max(1, inputs.minMatches ?? DEFAULT_MIN_MATCHES);
  const decay = Math.min(1, Math.max(0.5, inputs.decay ?? DEFAULT_DECAY));

  const rows = (inputs.history || [])
    .filter((row) => Number(row.round) > 0 && Number(row.round) < inputs.gw)
    .sort((a, b) => Number(a.round) - Number(b.round))
    .slice(-lookback);

  let raw: PointsDistribution;
  if (rows.length >= minMatches) {
    // Recency weights: the most recent match counts most, older ones fade.
    const weights = rows.map((_row, index) => Math.pow(decay, rows.length - 1 - index));
    const byPoints = new Map<number, number>();
    rows.forEach((row, index) => {
      const points = Number(row.total_points) || 0;
      byPoints.set(points, (byPoints.get(points) || 0) + weights[index]);
    });
    let outcomes = [...byPoints.entries()].map(([points, weight]) => ({ points, probability: weight }));
    const priorWeight = Math.min(0.5, Math.max(0, inputs.priorWeight ?? 0));
    if (priorWeight > 0 && inputs.prior && inputs.prior.length > 0) {
      const playerTotal = outcomes.reduce((sum, outcome) => sum + outcome.probability, 0) || 1;
      const mixed = new Map<number, number>();
      for (const outcome of outcomes) {
        mixed.set(outcome.points, (mixed.get(outcome.points) || 0) + ((1 - priorWeight) * outcome.probability) / playerTotal);
      }
      for (const outcome of inputs.prior) {
        mixed.set(outcome.points, (mixed.get(outcome.points) || 0) + priorWeight * outcome.probability);
      }
      outcomes = [...mixed.entries()].map(([points, probability]) => ({ points, probability }));
    }
    raw = summarise(outcomes, rows.length, "player");
  } else if (inputs.prior && inputs.prior.length > 0) {
    raw = summarise(inputs.prior, rows.length, "position_prior");
  } else {
    raw = summarise([{ points: 2, probability: 1 }], rows.length, "none");
  }

  if (typeof inputs.meanAnchor === "number" && Number.isFinite(inputs.meanAnchor)) {
    const shift = inputs.meanAnchor - raw.expected;
    const shifted = raw.outcomes.map((outcome) => ({
      points: Math.max(0, outcome.points + shift),
      probability: outcome.probability,
    }));
    const anchored = summarise(shifted, raw.matches, raw.basis);
    return { ...anchored, expected: Math.round(inputs.meanAnchor * 1000) / 1000 };
  }

  return raw;
}

/** Compare a distribution's call against the outcome it was making a call about. */
export interface DistributionScore {
  samples: number;
  brier: number;
  baseRateBrier: number;
  observedRate: number;
  meanPredicted: number;
}

/** Brier score for the P(10+) call, against always predicting the base rate. */
export function scoreTenPlus(predictions: Array<{ probability: number; hit: boolean }>): DistributionScore {
  if (predictions.length === 0) {
    return { samples: 0, brier: 0, baseRateBrier: 0, observedRate: 0, meanPredicted: 0 };
  }
  const baseRate = predictions.filter((item) => item.hit).length / predictions.length;
  const brier =
    predictions.reduce((sum, item) => sum + (item.probability - (item.hit ? 1 : 0)) ** 2, 0) / predictions.length;
  const baseRateBrier = predictions.reduce((sum, item) => sum + (baseRate - (item.hit ? 1 : 0)) ** 2, 0) / predictions.length;
  return {
    samples: predictions.length,
    brier: Math.round(brier * 10000) / 10000,
    baseRateBrier: Math.round(baseRateBrier * 10000) / 10000,
    observedRate: Math.round(baseRate * 10000) / 10000,
    meanPredicted:
      Math.round((predictions.reduce((sum, item) => sum + item.probability, 0) / predictions.length) * 10000) / 10000,
  };
}
