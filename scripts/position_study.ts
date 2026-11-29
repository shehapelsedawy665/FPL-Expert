/**
 * Does the projection value defenders and keepers correctly?
 *
 * The overall study averages every player together, which hides the positions
 * where points come from a different source: a keeper and a centre back score
 * from clean sheets and saves, a forward from goals. This measures each position
 * separately, with and without the structural clean-sheet features, so a change
 * that helps defenders is visible even when it is neutral overall.
 *
 * Run: npx tsx scripts/position_study.ts
 */

import { FEATURE_NAMES } from "../services/feature_projection";
import { buildSamples, fitFeatureModel, predictFeaturePoints, type Model } from "./feature_study";

const TRAIN = ["2022-23", "2023-24"];
const TEST = "2024-25";
const STRUCTURAL = ["expectedConcededStructural", "cleanSheetProbability", "cleanSheetPoints", "savePointsExpected"];
const POSITIONS: Record<number, string> = { 1: "GK", 2: "DEF", 3: "MID", 4: "FWD" };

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

function withoutStructural(sample: any): any {
  const features = { ...sample.features };
  for (const name of STRUCTURAL) features[name] = 0;
  return { ...sample, features };
}

function main(): void {
  const train = TRAIN.flatMap(buildSamples);
  const test = buildSamples(TEST);
  const group = (samples: any[]) => {
    const map = new Map<number, any[]>();
    for (const sample of samples) map.set(sample.position, [...(map.get(sample.position) || []), sample]);
    return map;
  };
  const plainTrain = group(train.map(withoutStructural));
  const fullTrain = group(train);
  const testByPosition = group(test);

  const report: Record<string, any> = {};
  for (const [position, samples] of testByPosition) {
    const plain = fitFeatureModel(plainTrain.get(position) as any);
    const full = fitFeatureModel(fullTrain.get(position) as any);
    const targets = samples.map((sample) => sample.target);
    const predict = (model: Model) => samples.map((sample) => predictFeaturePoints(model, sample));
    const mae = (preds: number[]) => preds.reduce((sum, value, i) => sum + Math.abs(value - targets[i]), 0) / preds.length;
    const topFifteen = (preds: number[]) =>
      preds
        .map((value, index) => ({ value, target: targets[index] }))
        .sort((a, b) => b.value - a.value)
        .slice(0, 15)
        .reduce((sum, item) => sum + item.target, 0) / 15;
    const plainPreds = predict(plain);
    const fullPreds = predict(full);
    report[POSITIONS[position] || String(position)] = {
      players: samples.length,
      actualMean: Number((targets.reduce((sum, value) => sum + value, 0) / targets.length).toFixed(3)),
      historyOnly: {
        corr: Number(spearman(plainPreds, targets).toFixed(3)),
        mae: Number(mae(plainPreds).toFixed(3)),
        topFifteen: Number(topFifteen(plainPreds).toFixed(2)),
        predictedMean: Number((plainPreds.reduce((s, v) => s + v, 0) / plainPreds.length).toFixed(3)),
      },
      structural: {
        corr: Number(spearman(fullPreds, targets).toFixed(3)),
        mae: Number(mae(fullPreds).toFixed(3)),
        topFifteen: Number(topFifteen(fullPreds).toFixed(2)),
        predictedMean: Number((fullPreds.reduce((s, v) => s + v, 0) / fullPreds.length).toFixed(3)),
      },
    };
  }
  console.log(JSON.stringify({ trainSeasons: TRAIN, testSeason: TEST, positions: report }, null, 2));
}

main();
