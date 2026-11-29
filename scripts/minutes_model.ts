/**
 * Minutes security: does splitting the projection into "will he start?" and
 * "how many points does he score when he starts?" beat a single points model?
 *
 * Everything is point in time: the features are the same ones the points model
 * uses (all built from rows before the gameweek), the targets are the gameweek
 * being predicted, and the model is trained on seasons other than the one it is
 * scored on.
 *
 * Measured result (train 2022-23 + 2023-24, test 2024-25): the start model is
 * well calibrated (players it rates 80-100% started 87.6% of the time), but the
 * two-stage projection does not beat the single points model - rank correlation
 * 0.327 vs 0.325, MAE 2.12 vs 2.13 - and through the season simulator it loses
 * 45 points a season on average (1725 / 1805 / 2036 against 1807 / 1811 / 2083
 * over ten seeds, each season held out). Kept as a documented negative result;
 * the simulator only uses it when --minutes is passed explicitly.
 *
 * Run: npx tsx scripts/minutes_model.ts [trainSeasons] [testSeason] [outPath]
 */

import fs from "node:fs";
import { blendExpected, setSeasonWindow } from "./simulate_v4";
import {
  buildSamples,
  fitFeatureModel,
  predictFeaturePoints,
  teamFormOf,
  type Model,
  type TwoStageModel,
} from "./feature_study";
import { loadSeason } from "./simulate_seasons";

type Sample = ReturnType<typeof buildSamples>[number];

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
    numerator += (a[index] - meanA) * (b[index] - meanB);
    denomA += (a[index] - meanA) ** 2;
    denomB += (b[index] - meanB) ** 2;
  }
  if (denomA === 0 || denomB === 0) return 0;
  return numerator / Math.sqrt(denomA * denomB);
}

function spearman(a: number[], b: number[]): number {
  return pearson(rank(a), rank(b));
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

/** Fit start / points-given-start / points-given-sub for one position group. */
function fitTwoStage(samples: Sample[]): TwoStageModel {
  const withMinutes = samples.filter((sample) => Number.isFinite(sample.minutes));
  const startSamples = withMinutes.map((sample) => ({ ...sample, target: (sample.minutes || 0) >= 60 ? 1 : 0 }));
  const startedSamples = withMinutes.filter((sample) => (sample.minutes || 0) >= 60);
  const subSamples = withMinutes.filter((sample) => (sample.minutes || 0) < 60);
  return {
    start: fitFeatureModel(startSamples),
    givenStart: fitFeatureModel(startedSamples),
    givenSub: fitFeatureModel(subSamples),
  };
}

function mixtureScore(model: TwoStageModel) {
  return (sample: Sample): number => {
    const probability = Math.max(0, Math.min(1, predictFeaturePoints(model.start, sample)));
    const started = Math.max(0, predictFeaturePoints(model.givenStart, sample));
    const subbed = Math.max(0, predictFeaturePoints(model.givenSub, sample));
    return probability * started + (1 - probability) * subbed;
  };
}

function startProbability(model: TwoStageModel) {
  return (sample: Sample): number => Math.max(0, Math.min(1, predictFeaturePoints(model.start, sample)));
}

async function main() {
  const trainSeasons = process.argv[2] ? process.argv[2].split(",") : ["2022-23", "2023-24"];
  const testSeason = process.argv[3] || "2024-25";

  const samplesBySeason = new Map<string, Sample[]>();
  for (const season of new Set([...trainSeasons, testSeason])) samplesBySeason.set(season, buildSamples(season));
  const train = trainSeasons.flatMap((season) => samplesBySeason.get(season) || []);
  const test = samplesBySeason.get(testSeason) || [];

  const byPositionTrain = new Map<number, Sample[]>();
  for (const sample of train) byPositionTrain.set(sample.position, [...(byPositionTrain.get(sample.position) || []), sample]);
  const single = new Map<number, Model>();
  const twoStage = new Map<number, TwoStageModel>();
  for (const [position, group] of byPositionTrain) {
    single.set(position, fitFeatureModel(group));
    twoStage.set(position, fitTwoStage(group));
  }

  const singleScore = (sample: Sample) => {
    const model = single.get(sample.position);
    return model ? predictFeaturePoints(model, sample) : 0;
  };
  const mixtureByPosition = new Map<number, (sample: Sample) => number>();
  const startByPosition = new Map<number, (sample: Sample) => number>();
  for (const [position, model] of twoStage) {
    mixtureByPosition.set(position, mixtureScore(model));
    startByPosition.set(position, startProbability(model));
  }
  const mixture = (sample: Sample) => mixtureByPosition.get(sample.position)?.(sample) ?? 0;
  const startProbabilityScore = (sample: Sample) => startByPosition.get(sample.position)?.(sample) ?? 0;

  const testDataset = loadSeason(testSeason, { "2022-23": "2021-22", "2023-24": "2022-23", "2024-25": "2023-24" }[testSeason] || null);
  const lastGw = Math.max(...[...testDataset.live.keys()]);
  setSeasonWindow(lastGw, [1, 2, 3, 4, 5, 6], Array.from({ length: lastGw - 6 }, (_u, index) => index + 7));
  const shippedCache = new Map<number, Map<number, number>>();
  const shippedScore = (sample: Sample) => {
    if (!shippedCache.has(sample.gw)) shippedCache.set(sample.gw, blendExpected(testDataset, sample.gw, 0.7, false, sample.gw));
    return shippedCache.get(sample.gw)!.get(sample.id) || 0;
  };

  // How well does the start model call starts at all? Accuracy and calibration
  // on the held-out season, over players it has a projection for.
  const startBuckets = new Map<number, { predicted: number[]; actual: number[] }>();
  for (const sample of test) {
    const probability = startProbabilityScore(sample);
    const bucket = Math.min(4, Math.floor(probability * 5));
    const entry = startBuckets.get(bucket) || { predicted: [], actual: [] };
    entry.predicted.push(probability);
    entry.actual.push((sample.minutes || 0) >= 60 ? 1 : 0);
    startBuckets.set(bucket, entry);
  }
  const calibration = [...startBuckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bucket, entry]) => ({
      predictedRange: `${bucket * 20}-${bucket * 20 + 20}%`,
      samples: entry.predicted.length,
      meanPredicted: Math.round(mean(entry.predicted) * 1000) / 1000,
      actualStartRate: Math.round(mean(entry.actual) * 1000) / 1000,
    }));

  const results = {
    trainSeasons,
    testSeason,
    samples: { train: train.length, test: test.length },
    startModelCalibration: calibration,
    evaluation: [
      evaluate("single points model", test, singleScore),
      evaluate("two-stage (start probability x points given start)", test, mixture),
      evaluate("start probability alone", test, startProbabilityScore),
      evaluate("shipped projection", test, shippedScore),
    ],
  };
  console.log(JSON.stringify(results, null, 2));

  const saved = {
    trainSeasons,
    testSeason,
    models: Object.fromEntries([...twoStage.entries()].map(([position, model]) => [String(position), model])),
    single: Object.fromEntries([...single.entries()].map(([position, model]) => [String(position), model])),
  };
  const outPath = process.argv[4] || "/tmp/minutes_model.json";
  fs.writeFileSync(outPath, JSON.stringify(saved));
}

if (process.argv[1] && process.argv[1].endsWith("minutes_model.ts")) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
