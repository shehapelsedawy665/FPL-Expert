/**
 * Should the projection care more about the players who actually return points?
 *
 * The same features, the same split, the same ridge, except that training rows
 * are weighted by how many points the player scored. A squad is built and a
 * captain chosen from the top of the projection, so a model that is accurate in
 * the middle of the distribution but blurs the top may be the wrong model even
 * when its average error looks fine.
 *
 * Run: npx tsx scripts/ridge_weight_study.ts
 */

import { FEATURE_NAMES } from "../services/feature_projection";
import { buildSamples, fitFeatureModel, predictFeaturePoints, type Model } from "./feature_study";

const TRAIN = ["2022-23", "2023-24"];
const TEST = "2024-25";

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
  const train = TRAIN.flatMap(buildSamples);
  const test = buildSamples(TEST);
  const byPosition = new Map<number, any[]>();
  for (const sample of train) byPosition.set(sample.position, [...(byPosition.get(sample.position) || []), sample]);

  const plain = new Map<number, Model>();
  const weighted = new Map<number, Model>();
  for (const [position, samples] of byPosition) {
    plain.set(position, fitFeatureModel(samples));
    weighted.set(position, fitFeatureModel(samples, 1, (sample: any) => 1 + Math.max(0, sample.target) / 4));
  }

  const gws = [...new Set(test.map((sample) => sample.gw))].filter((gw) => gw >= 2).sort((a, b) => a - b);
  const rows: Array<{ gw: number; plainCorr: number; weightedCorr: number; plainMae: number; weightedMae: number }> = [];
  for (const gw of gws) {
    const samples = test.filter((sample) => sample.gw === gw);
    if (samples.length < 40) continue;
    const targets = samples.map((sample) => sample.target);
    const plainPred = samples.map((sample) => predictFeaturePoints(plain.get(sample.position) as Model, sample));
    const weightedPred = samples.map((sample) => predictFeaturePoints(weighted.get(sample.position) as Model, sample));
    const mae = (preds: number[]) => preds.reduce((sum, value, i) => sum + Math.abs(value - targets[i]), 0) / preds.length;
    rows.push({ gw, plainCorr: spearman(plainPred, targets), weightedCorr: spearman(weightedPred, targets), plainMae: mae(plainPred), weightedMae: mae(weightedPred) });
  }

  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const topFifteen = (models: Map<number, Model>) => {
    const scored = test.map((sample) => ({ target: sample.target, prediction: predictFeaturePoints(models.get(sample.position) as Model, sample) }));
    return mean(scored.sort((a, b) => b.prediction - a.prediction).slice(0, 15).map((item) => item.target));
  };

  console.log(
    JSON.stringify(
      {
        trainSeasons: TRAIN,
        testSeason: TEST,
        gameweeks: rows.length,
        plain: { rankCorrelation: mean(rows.map((row) => row.plainCorr)), mae: mean(rows.map((row) => row.plainMae)), topFifteen: topFifteen(plain) },
        weighted: { rankCorrelation: mean(rows.map((row) => row.weightedCorr)), mae: mean(rows.map((row) => row.weightedMae)), topFifteen: topFifteen(weighted) },
      },
      null,
      2
    )
  );
}

main();
