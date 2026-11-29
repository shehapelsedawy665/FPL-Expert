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

const PREVIOUS: Record<string, string> = {
  "2022-23": "2021-22",
  "2023-24": "2022-23",
  "2024-25": "2023-24",
};

const FEATURES = [
  "minutes5",
  "startShare5",
  "pointsPerGame5",
  "pointsPer90_5",
  "xgi90_5",
  "xg90_5",
  "xa90_5",
  "bonus90_5",
  "saves90_5",
  "cleanSheets90_5",
  "teamGoalsFor90",
  "teamGoalsAgainst90",
  "fixtureDifficulty",
  "home",
  "price",
  "priceChange3",
  "ownership",
  "ownershipChange3",
  "priorXg90",
  "priorStartShare",
  "fplExpectedPoints5",
  "ict90_5",
  "threat90_5",
  "creativity90_5",
  "influence90_5",
  "bps90_5",
  "expectedConceded90_5",
  "netTransfers3",
] as const;

type FeatureName = (typeof FEATURES)[number];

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
  const rows = (dataset.history.get(id) || []).slice().sort((a, b) => Number(a.round) - Number(b.round));
  const before = rows.filter((row) => Number(row.round) < gw);
  const last5 = before.slice(-5);
  const last3 = before.slice(-3);
  if (last5.length < 3) return null;
  const minutes5 = mean(last5.map((row) => Number(row.minutes)));
  if (minutes5 < 45) return null;
  const nineties5 = Math.max(1, last5.reduce((sum, row) => sum + Number(row.minutes), 0) / 90);

  let goalsFor = 0;
  let goalsAgainst = 0;
  let teamGames = 0;
  for (let previous = 1; previous < gw; previous += 1) {
    const entry = form.get(`${player.team}-${previous}`);
    if (!entry) continue;
    goalsFor += entry.gf;
    goalsAgainst += entry.ga;
    teamGames += 1;
  }
  const fixtures = dataset.fixturesByTeamGw.get(`${player.team}-${gw}`) || [];
  const fixtureDifficulty = fixtures.length === 0 ? 3 : mean(fixtures.map((fixture) => fixture.difficulty));
  const home = fixtures.length === 0 ? 0 : (fixtures[0].is_home ? 1 : 0);
  const priceChange3 = last3.length >= 2 ? Number(last3[last3.length - 1].value ?? 0) - Number(last3[0].value ?? 0) : 0;
  const ownershipChange3 =
    last3.length >= 2 ? Number(last3[last3.length - 1].selected ?? 0) - Number(last3[0].selected ?? 0) : 0;
  const prior = dataset.priors.get(id);

  return {
    minutes5,
    startShare5: mean(last5.map((row) => (Number(row.minutes) >= 60 ? 1 : 0))),
    pointsPerGame5: mean(last5.map((row) => Number(row.total_points))),
    pointsPer90_5: last5.reduce((sum, row) => sum + Number(row.total_points), 0) / nineties5,
    xgi90_5: last5.reduce((sum, row) => sum + Number(row.expected_goals) + Number(row.expected_assists), 0) / nineties5,
    xg90_5: last5.reduce((sum, row) => sum + Number(row.expected_goals), 0) / nineties5,
    xa90_5: last5.reduce((sum, row) => sum + Number(row.expected_assists), 0) / nineties5,
    bonus90_5: last5.reduce((sum, row) => sum + Number(row.bonus), 0) / nineties5,
    saves90_5: last5.reduce((sum, row) => sum + Number(row.saves), 0) / nineties5,
    cleanSheets90_5: last5.reduce((sum, row) => sum + Number(row.clean_sheets), 0) / nineties5,
    teamGoalsFor90: teamGames === 0 ? 1.4 : goalsFor / teamGames,
    teamGoalsAgainst90: teamGames === 0 ? 1.4 : goalsAgainst / teamGames,
    fixtureDifficulty,
    home,
    price: player.price,
    priceChange3,
    ownership: Number(last5[last5.length - 1].selected ?? 0),
    ownershipChange3,
    priorXg90: prior?.xg90 ?? 0,
    priorStartShare: prior?.startShare ?? 0,
    fplExpectedPoints5: mean(last5.map((row) => Number(row.xP ?? 0))),
    ict90_5: last5.reduce((sum, row) => sum + Number(row.ict_index ?? 0), 0) / nineties5,
    threat90_5: last5.reduce((sum, row) => sum + Number(row.threat ?? 0), 0) / nineties5,
    creativity90_5: last5.reduce((sum, row) => sum + Number(row.creativity ?? 0), 0) / nineties5,
    influence90_5: last5.reduce((sum, row) => sum + Number(row.influence ?? 0), 0) / nineties5,
    bps90_5: last5.reduce((sum, row) => sum + Number(row.bps ?? 0), 0) / nineties5,
    expectedConceded90_5: last5.reduce((sum, row) => sum + Number(row.expected_goals_conceded ?? 0), 0) / nineties5,
    netTransfers3:
      last3.length >= 2
        ? (Number(last3[last3.length - 1].transfers_balance ?? 0) - Number(last3[0].transfers_balance ?? 0)) / 1000
        : 0,
  };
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
    out.set(id, Math.max(0, predict(model, { season: "", gw, id, position: player.position, target: 0, features })));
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
}

function fitModel(samples: Sample[], lambda = 1): Model {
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
    for (let i = 0; i < dim; i += 1) {
      xty[i] += design[row][i] * targets[row];
      for (let j = 0; j < dim; j += 1) xtx[i][j] += design[row][i] * design[row][j];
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
  return { weights: coefficients.slice(1), mean: means, sd: sds, intercept: coefficients[0] };
}

function predict(model: Model, sample: Sample): number {
  let value = model.intercept;
  FEATURES.forEach((feature, index) => {
    value += model.weights[index] * ((sample.features[feature] - model.mean[index]) / model.sd[index]);
  });
  return value;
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
