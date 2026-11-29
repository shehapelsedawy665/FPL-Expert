/**
 * Does a gradient-boosted model beat the ridge on the same features?
 *
 * Same point-in-time features, same split: fitted on two whole seasons and
 * measured on a third that was never in the training set. The booster is a
 * sum of shallow decision stumps, which is the simplest honest version of the
 * family the user asked about (XGBoost/LightGBM); nothing here needs a native
 * library, so it can run inside the free stack.
 *
 * Run: npx tsx scripts/gbm_study.ts
 */

import { FEATURE_NAMES } from "../services/feature_projection";
import { buildSamples, fitFeatureModel, predictFeaturePoints, type Model } from "./feature_study";

interface Row {
  gw: number;
  id: number;
  position: number;
  target: number;
  x: number[];
}

interface Stump {
  feature: number;
  threshold: number;
  left: number;
  right: number;
}

const TRAIN = ["2022-23", "2023-24"];
const TEST = "2024-25";

function rowsFor(season: string): Row[] {
  return buildSamples(season).map((sample) => ({
    gw: sample.gw,
    id: sample.id,
    position: sample.position,
    target: sample.target,
    x: FEATURE_NAMES.map((name) => Number(sample.features[name]) || 0),
  }));
}

function standardise(rows: Row[]): { rows: Row[]; mean: number[]; sd: number[] } {
  const n = rows.length;
  const mean = FEATURE_NAMES.map((_u, j) => rows.reduce((sum, row) => sum + row.x[j], 0) / n);
  const sd = FEATURE_NAMES.map((_u, j) => {
    const variance = rows.reduce((sum, row) => sum + (row.x[j] - mean[j]) ** 2, 0) / n;
    return Math.sqrt(variance) || 1;
  });
  return {
    mean,
    sd,
    rows: rows.map((row) => ({ ...row, x: row.x.map((value, j) => (value - mean[j]) / sd[j]) })),
  };
}

function apply(row: Row, mean: number[], sd: number[]): number[] {
  return row.x.map((value, j) => (value - mean[j]) / sd[j]);
}

/**
 * Gradient boosting with decision stumps. Each round fits the stump that most
 * reduces squared error on the current residuals, then takes a small step.
 */
function fitBoosted(rows: Row[], rounds = 150, rate = 0.06, candidates = 24): { base: number; stumps: Stump[] } {
  const base = rows.reduce((sum, row) => sum + row.target, 0) / rows.length;
  const prediction = new Array(rows.length).fill(base);
  const stumps: Stump[] = [];
  const residual = () => rows.map((row, i) => row.target - prediction[i]);

  for (let round = 0; round < rounds; round += 1) {
    const r = residual();
    let best: { stump: Stump; gain: number } | null = null;
    for (let j = 0; j < FEATURE_NAMES.length; j += 1) {
      const values = rows.map((row) => row.x[j]).sort((a, b) => a - b);
      for (let c = 0; c < candidates; c += 1) {
        const threshold = values[Math.floor(((c + 1) / (candidates + 1)) * values.length)];
        let leftSum = 0;
        let rightSum = 0;
        let leftCount = 0;
        let rightCount = 0;
        for (let i = 0; i < rows.length; i += 1) {
          if (rows[i].x[j] <= threshold) {
            leftSum += r[i];
            leftCount += 1;
          } else {
            rightSum += r[i];
            rightCount += 1;
          }
        }
        if (leftCount < 20 || rightCount < 20) continue;
        const left = leftSum / leftCount;
        const right = rightSum / rightCount;
        // Reduction in squared error, the objective the step is minimising.
        const gain = leftSum * left + rightSum * right;
        if (!best || gain > best.gain) {
          best = { stump: { feature: j, threshold, left, right }, gain };
        }
      }
    }
    if (!best) break;
    stumps.push(best.stump);
    for (let i = 0; i < rows.length; i += 1) {
      const stump = best.stump;
      prediction[i] += rate * (rows[i].x[stump.feature] <= stump.threshold ? stump.left : stump.right);
    }
  }
  return { base, stumps };
}

function boostPredict(model: { base: number; stumps: Stump[] }, x: number[]): number {
  let value = model.base;
  for (const stump of model.stumps) value += 0.06 * (x[stump.feature] <= stump.threshold ? stump.left : stump.right);
  return value;
}

function ranks(values: number[]): number[] {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
  const out = new Array(values.length).fill(0);
  for (let i = 0; i < order.length; i += 1) out[order[i].index] = i;
  return out;
}

function spearman(a: number[], b: number[]): number {
  const ra = ranks(a);
  const rb = ranks(b);
  const n = a.length;
  const meanA = ra.reduce((s, v) => s + v, 0) / n;
  const meanB = rb.reduce((s, v) => s + v, 0) / n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i += 1) {
    cov += (ra[i] - meanA) * (rb[i] - meanB);
    va += (ra[i] - meanA) ** 2;
    vb += (rb[i] - meanB) ** 2;
  }
  return cov / Math.sqrt(va * vb);
}

function main(): void {
  const trainRaw = TRAIN.flatMap(rowsFor);
  const testRaw = rowsFor(TEST);
  const train = standardise(trainRaw);
  const rawVector = (row: Row) => Object.fromEntries(FEATURE_NAMES.map((name, j) => [name, row.x[j]])) as any;
  const test = testRaw.map((row) => ({ ...row, x: apply(row, train.mean, train.sd) }));

  const group = (rows: Row[]) => {
    const map = new Map<number, Row[]>();
    for (const row of rows) map.set(row.position, [...(map.get(row.position) || []), row]);
    return map;
  };
  const trainByPosition = group(train.rows);
  // The ridge reads whole samples, with their named features.
  const sampleByPosition = new Map<number, any[]>();
  for (const sample of TRAIN.flatMap(buildSamples)) {
    sampleByPosition.set(sample.position, [...(sampleByPosition.get(sample.position) || []), sample]);
  }

  const boosted = new Map<number, { base: number; stumps: Stump[] }>();
  const ridge = new Map<number, Model>();
  for (const [position, rows] of trainByPosition) {
    boosted.set(position, fitBoosted(rows));
    ridge.set(position, fitFeatureModel(sampleByPosition.get(position) as any));
  }

  // The ridge standardises internally, so it reads the raw feature values.
  const ridgeAll = test.map((row, i) => predictFeaturePoints(ridge.get(row.position) as Model, { features: rawVector(testRaw[i]) } as any));
  const boostAll = test.map((row) => boostPredict(boosted.get(row.position) as any, row.x));

  const perGw: Array<{ gw: number; ridgeCorr: number; boostCorr: number; ridgeMae: number; boostMae: number }> = [];
  const gws = [...new Set(test.map((row) => row.gw))].filter((gw) => gw >= 2).sort((a, b) => a - b);
  for (const gw of gws) {
    const index = test.map((row, i) => (row.gw === gw ? i : -1)).filter((i) => i >= 0);
    if (index.length < 40) continue;
    const targets = index.map((i) => test[i].target);
    const mae = (preds: number[]) => preds.reduce((sum, value, k) => sum + Math.abs(value - targets[k]), 0) / preds.length;
    const ridgePred = index.map((i) => ridgeAll[i]);
    const boostPred = index.map((i) => boostAll[i]);
    perGw.push({
      gw,
      ridgeCorr: spearman(ridgePred, targets),
      boostCorr: spearman(boostPred, targets),
      ridgeMae: mae(ridgePred),
      boostMae: mae(boostPred),
    });
  }

  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const topFifteen = (preds: number[]) =>
    mean(
      test
        .map((row, i) => ({ target: row.target, prediction: preds[i] }))
        .sort((a, b) => b.prediction - a.prediction)
        .slice(0, 15)
        .map((item) => item.target)
    );

  console.log(
    JSON.stringify(
      {
        trainSeasons: TRAIN,
        testSeason: TEST,
        gameweeks: perGw.length,
        ridge: { rankCorrelation: mean(perGw.map((r) => r.ridgeCorr)), mae: mean(perGw.map((r) => r.ridgeMae)), topFifteen: topFifteen(ridgeAll) },
        boosted: { rankCorrelation: mean(perGw.map((r) => r.boostCorr)), mae: mean(perGw.map((r) => r.boostMae)), topFifteen: topFifteen(boostAll) },
        stumpsPerPosition: Object.fromEntries([...boosted.entries()].map(([position, model]) => [String(position), model.stumps.length])),
        perGw,
      },
      null,
      2
    )
  );
}

main();
