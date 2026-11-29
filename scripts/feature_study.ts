/**
 * Which point-in-time features actually predict next-gameweek points?
 *
 * Everything here is built from rows before the gameweek being predicted: form
 * windows, per-90 rates, minutes security, team form, fixture difficulty, price
 * and ownership movement, and last season's rates. Nothing reads the gameweek it
 * is predicting or anything after it.
 *
 * The study answers two questions with held-out seasons, not with a fit on the
 * same data:
 *   1. which features carry rank information about next-gameweek points, and
 *   2. does a model built from them beat both a form baseline and the shipped
 *      projection at picking the players who actually score.
 *
 * Run: npx tsx scripts/feature_study.ts [trainSeasons] [testSeason]
 */

import { blendExpected, Dataset, setSeasonWindow } from "./simulate_v4";
import { loadSeason, parseCsv, DATA_ROOT } from "./simulate_seasons";
import {
  FEATURE_NAMES,
  computeFeatureVector,
  defensiveContributionPoints,
  predictPoints,
  type FeatureName,
} from "../services/feature_projection";

const PREVIOUS: Record<string, string> = {
  "2022-23": "2021-22",
  "2023-24": "2022-23",
  "2024-25": "2023-24",
};

// One list of features, owned by services/feature_projection.ts, so the study
// and the live app cannot drift apart.
const FEATURES = FEATURE_NAMES;
export type { FeatureName };

interface Sample {
  season: string;
  gw: number;
  id: number;
  position: number;
  target: number;
  features: Record<FeatureName, number>;
  /** Minutes actually played in the predicted gameweek. Only used to build the
   * minutes-security target, never as a feature. */
  minutes?: number;
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function rank(values: number[]): number[] {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
  const ranks = new Array(values.length).fill(0);
  let index = 0;
  while (index < order.length) {
    let end = index;
    while (end + 1 < order.length && order[end + 1].value === order[index].value) end += 1;
    const average = (index + end) / 2 + 1;
    for (let position = index; position <= end; position += 1) ranks[order[position].index] = average;
    index = end + 1;
  }
  return ranks;
}

function pearson(a: number[], b: number[]): number {
  if (a.length < 3) return 0;
  const meanA = mean(a);
  const meanB = mean(b);
  let numerator = 0;
  let denomA = 0;
  let denomB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const da = a[index] - meanA;
    const db = b[index] - meanB;
    numerator += da * db;
    denomA += da * da;
    denomB += db * db;
  }
  if (denomA === 0 || denomB === 0) return 0;
  return numerator / Math.sqrt(denomA * denomB);
}

function spearman(a: number[], b: number[]): number {
  return pearson(rank(a), rank(b));
}

/** Per-team goals for and against per gameweek, from finished fixtures only. */
function teamForm(season: string): Map<string, { gf: number; ga: number }> {
  const rows = parseCsv(`${DATA_ROOT}/${season}/fixtures.csv`);
  const out = new Map<string, { gf: number; ga: number }>();
  for (const row of rows) {
    const gw = Number(row.event);
    if (!gw || row.finished !== "True" && row.finished !== "true") continue;
    const homeGoals = Number(row.team_h_score);
    const awayGoals = Number(row.team_a_score);
    if (!Number.isFinite(homeGoals) || !Number.isFinite(awayGoals)) continue;
    for (const [team, gf, ga] of [
      [Number(row.team_h), homeGoals, awayGoals],
      [Number(row.team_a), awayGoals, homeGoals],
    ] as Array<[number, number, number]>) {
      const key = `${team}-${gw}`;
      out.set(key, { gf, ga });
    }
  }
  return out;
}

/** Feature vector for one player before gameweek `gw`. No target, no future. */
function featuresFor(
  dataset: Dataset,
  id: number,
  player: { name: string; position: number; team: number; price: number },
  gw: number,
  form: Map<string, { gf: number; ga: number }>
): Record<FeatureName, number> | null {
  return computeFeatureVector({
    history: dataset.history.get(id) || [],
    player,
    gw,
    fixturesByTeamGw: dataset.fixturesByTeamGw,
    teamForm: form,
    prior: dataset.priors.get(id) || null,
  });
}

export function buildSamples(season: string): Sample[] {
  const dataset = loadSeason(season, PREVIOUS[season] || null);
  const lastGw = Math.max(...[...dataset.live.keys()]);
  const form = teamForm(season);
  const samples: Sample[] = [];
  for (const [id, player] of dataset.players) {
    for (let gw = 6; gw <= lastGw; gw += 1) {
      const features = featuresFor(dataset, id, player, gw, form);
      if (!features) continue;
      const actual = dataset.live.get(gw)?.get(id);
      if (!actual) continue;
      samples.push({ season, gw, id, position: player.position, target: actual.points, features, minutes: actual.minutes });
    }
  }
  return samples;
}

/** Expected points for every player before gameweek `gw`, from a fitted model. */
export function expectedFromModel(
  dataset: Dataset,
  gw: number,
  models: Map<number, Model>,
  form: Map<string, { gf: number; ga: number }>,
  fallback?: (dataset: Dataset, gw: number) => Map<number, number>
): Map<number, number> {
  const out = new Map<number, number>();
  const shipped = fallback ? fallback(dataset, gw) : null;
  for (const [id, player] of dataset.players) {
    const features = featuresFor(dataset, id, player, gw, form);
    const model = models.get(player.position);
    if (!features || !model) {
      // No usable history yet (the opening gameweeks, or a player with no
      // minutes): fall back to the shipped projection rather than calling every
      // one of them worthless.
      out.set(id, shipped ? shipped.get(id) || 0 : 0);
      continue;
    }
    const projected = Math.max(0, predict(model, { season: "", gw, id, position: player.position, target: 0, features }));
    // Off by default so every earlier measurement stays reproducible; the
    // harness turns it on with FPL_STRUCTURAL_DC=1.
    const dc =
      process.env.FPL_STRUCTURAL_DC === "1"
        ? defensiveContributionPoints(dataset.history.get(id) || [], player.position, gw)
        : 0;
    out.set(id, projected + dc);
  }
  return out;
}

/** Feature vector for one player before gameweek `gw`, for callers outside this
 * module (the minutes study). Returns null when there is too little history. */
export function featuresBefore(
  dataset: Dataset,
  id: number,
  player: { name: string; position: number; team: number; price: number },
  gw: number,
  form: Map<string, { gf: number; ga: number }>
): Record<FeatureName, number> | null {
  return featuresFor(dataset, id, player, gw, form);
}

export type FeatureVector = Record<FeatureName, number>;

/**
 * Two-stage projection: how likely is this player to start, and how many points
 * does he score when he does? Expected points is the mixture of the start and
 * substitute models weighted by the start probability, so a high scorer who is
 * about to be benched no longer looks like a high scorer.
 */
export interface TwoStageModel {
  start: Model;
  givenStart: Model;
  givenSub: Model;
}

export function expectedFromTwoStage(
  dataset: Dataset,
  gw: number,
  models: Map<number, TwoStageModel>,
  form: Map<string, { gf: number; ga: number }>,
  fallback?: (dataset: Dataset, gw: number) => Map<number, number>
): Map<number, number> {
  const out = new Map<number, number>();
  const shipped = fallback ? fallback(dataset, gw) : null;
  for (const [id, player] of dataset.players) {
    const features = featuresFor(dataset, id, player, gw, form);
    const model = models.get(player.position);
    if (!features || !model) {
      out.set(id, shipped ? shipped.get(id) || 0 : 0);
      continue;
    }
    const sample: Sample = { season: "", gw, id, position: player.position, target: 0, features };
    const probability = Math.max(0, Math.min(1, predict(model.start, sample)));
    const started = Math.max(0, predict(model.givenStart, sample));
    const subbed = Math.max(0, predict(model.givenSub, sample));
    out.set(id, probability * started + (1 - probability) * subbed);
  }
  return out;
}

export function teamFormOf(season: string): Map<string, { gf: number; ga: number }> {
  return teamForm(season);
}

export { fitModel as fitFeatureModel, predict as predictFeaturePoints };

export interface Model {
  weights: number[];
  mean: number[];
  sd: number[];
  intercept: number;
  /** Level correction so each position's average lands where it actually lands. */
  calibration?: number;
}

function fitModel(samples: Sample[], lambda = 1, weightOf?: (sample: Sample) => number): Model {
  const dims = FEATURES.length;
  const means = FEATURES.map((feature) => mean(samples.map((sample) => sample.features[feature])));
  const sds = FEATURES.map((feature, index) => {
    const variance = mean(samples.map((sample) => (sample.features[feature] - means[index]) ** 2));
    return Math.sqrt(variance) || 1;
  });
  const design = samples.map((sample) => [1, ...FEATURES.map((feature, index) => (sample.features[feature] - means[index]) / sds[index])]);
  const targets = samples.map((sample) => sample.target);
  const dim = dims + 1;
  const xtx: number[][] = Array.from({ length: dim }, () => new Array(dim).fill(0));
  const xty = new Array(dim).fill(0);
  for (let row = 0; row < design.length; row += 1) {
    // Optional sample weight, so a study can ask whether the model should care
    // more about the players who actually return points.
    const weight = weightOf ? weightOf(samples[row]) : 1;
    for (let i = 0; i < dim; i += 1) {
      xty[i] += weight * design[row][i] * targets[row];
      for (let j = 0; j < dim; j += 1) xtx[i][j] += weight * design[row][i] * design[row][j];
    }
  }
  for (let i = 1; i < dim; i += 1) xtx[i][i] += lambda;
  // Gaussian elimination with partial pivoting.
  const matrix = xtx.map((row, index) => [...row, xty[index]]);
  for (let column = 0; column < dim; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < dim; row += 1) {
      if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) pivot = row;
    }
    [matrix[column], matrix[pivot]] = [matrix[pivot], matrix[column]];
    const divisor = matrix[column][column] || 1;
    for (let index = column; index <= dim; index += 1) matrix[column][index] /= divisor;
    for (let row = 0; row < dim; row += 1) {
      if (row === column) continue;
      const factor = matrix[row][column];
      if (factor === 0) continue;
      for (let index = column; index <= dim; index += 1) matrix[row][index] -= factor * matrix[column][index];
    }
  }
  const coefficients = matrix.map((row) => row[dim]);
  const fitted: Model = { weights: coefficients.slice(1), mean: means, sd: sds, intercept: coefficients[0] };
  // Level correction: the ratio between what these players actually scored and
  // what the fitted model says they would. Fitted on the same rows, applied to
  // the held-out season, so it fixes the level without touching the ranking.
  const predicted = samples.map((sample) => predictPoints(fitted, sample.features));
  const predictedMean = mean(predicted);
  const actualMean = mean(targets);
  if (predictedMean > 0.05) fitted.calibration = Math.round((actualMean / predictedMean) * 1000) / 1000;
  return fitted;
}

function predict(model: Model, sample: Sample): number {
  return predictPoints(model, sample.features);
}

function evaluate(label: string, samples: Sample[], score: (sample: Sample) => number) {
  const byGw = new Map<string, Sample[]>();
  for (const sample of samples) {
    const key = `${sample.season}-${sample.gw}`;
    byGw.set(key, [...(byGw.get(key) || []), sample]);
  }
  const correlations: number[] = [];
  const topPoints: number[] = [];
  const allErrors: number[] = [];
  for (const group of byGw.values()) {
    if (group.length < 20) continue;
    const predicted = group.map(score);
    const actual = group.map((sample) => sample.target);
    correlations.push(spearman(predicted, actual));
    group.forEach((sample, index) => allErrors.push(Math.abs(predicted[index] - sample.target)));
    const order = group.map((sample, index) => ({ sample, value: predicted[index] })).sort((a, b) => b.value - a.value);
    topPoints.push(mean(order.slice(0, 15).map((entry) => entry.sample.target)));
  }
  return {
    label,
    gameweeks: correlations.length,
    meanRankCorrelation: Math.round(mean(correlations) * 1000) / 1000,
    meanAbsoluteError: Math.round(mean(allErrors) * 100) / 100,
    topFifteenMeanPoints: Math.round(mean(topPoints) * 100) / 100,
  };
}

async function main() {
  const trainSeasons = process.argv[2] ? process.argv[2].split(",") : ["2022-23", "2023-24"];
  const testSeason = process.argv[3] || "2024-25";

  const samplesBySeason = new Map<string, Sample[]>();
  for (const season of new Set([...trainSeasons, testSeason])) {
    samplesBySeason.set(season, buildSamples(season));
  }
  const train = trainSeasons.flatMap((season) => samplesBySeason.get(season) || []);
  const test = samplesBySeason.get(testSeason) || [];
  const testDataset = loadSeason(testSeason, PREVIOUS[testSeason] || null);
  setSeasonWindow(
    Math.max(...[...testDataset.live.keys()]),
    [1, 2, 3, 4, 5, 6],
    Array.from({ length: Math.max(...[...testDataset.live.keys()]) - 6 }, (_u, index) => index + 7)
  );

  // Rank information in each single feature, measured on the held-out season so
  // the ranking is not a fit artefact.
  const correlations = FEATURES.map((feature) => {
    const byGw = new Map<string, Sample[]>();
    for (const sample of test) {
      const key = `${sample.gw}`;
      byGw.set(key, [...(byGw.get(key) || []), sample]);
    }
    const values: number[] = [];
    for (const group of byGw.values()) {
      if (group.length < 20) continue;
      values.push(spearman(group.map((sample) => sample.features[feature]), group.map((sample) => sample.target)));
    }
    return { feature, meanRankCorrelation: Math.round(mean(values) * 1000) / 1000 };
  }).sort((a, b) => b.meanRankCorrelation - a.meanRankCorrelation);

  const byPosition = new Map<number, Sample[]>();
  for (const sample of train) byPosition.set(sample.position, [...(byPosition.get(sample.position) || []), sample]);
  const models = new Map<number, Model>();
  for (const [position, group] of byPosition) models.set(position, fitModel(group));

  const modelScore = (sample: Sample) => {
    const model = models.get(sample.position);
    return model ? predict(model, sample) : 0;
  };
  const formScore = (sample: Sample) => sample.features.pointsPerGame5;
  const xgiScore = (sample: Sample) => sample.features.xgi90_5;
  const shippedCache = new Map<number, Map<number, number>>();
  const shippedScore = (sample: Sample) => {
    if (!shippedCache.has(sample.gw)) {
      shippedCache.set(sample.gw, blendExpected(testDataset, sample.gw, 0.7, false, sample.gw));
    }
    return shippedCache.get(sample.gw)!.get(sample.id) || 0;
  };

  const results = {
    trainSeasons,
    testSeason,
    samples: { train: train.length, test: test.length },
    featureRankCorrelation: correlations,
    evaluation: [
      evaluate("feature model", test, modelScore),
      evaluate("form only (points per game, last 5)", test, formScore),
      evaluate("xGI per 90, last 5", test, xgiScore),
      evaluate("shipped projection", test, shippedScore),
    ],
  };
  console.log(JSON.stringify(results, null, 2));
}

// Only run the study when this file is the entry point: the simulator imports
// the fitting code, and an unguarded main would try to load argv as a season.
if (process.argv[1] && process.argv[1].endsWith("feature_study.ts")) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
