/**
 * Where the projection is biased: by position and by price.
 *
 * A model that is unbiased on average can still be wrong in the places that
 * decide a squad: expensive players and cheap defenders. This measures the mean
 * prediction minus the mean result on a held-out season, split both ways.
 *
 * Run: npx tsx scripts/bias_study.ts 2022-23,2023-24 2024-25
 */

import { buildSamples, fitFeatureModel, predictFeaturePoints, type Model } from "./feature_study";

function main(): void {
  const trainSeasons = (process.argv[2] || "2022-23,2023-24").split(",");
  const testSeason = process.argv[3] || "2024-25";
  const train = trainSeasons.flatMap(buildSamples);
  const test = buildSamples(testSeason);

  const byPosition = new Map<number, any[]>();
  for (const sample of train) byPosition.set(sample.position, [...(byPosition.get(sample.position) || []), sample]);
  const models = new Map<number, Model>();
  for (const [position, samples] of byPosition) models.set(position, fitFeatureModel(samples as any));

  const bracket = (price: number) => (price < 50 ? "4.0-4.9m" : price < 75 ? "5.0-7.4m" : price < 100 ? "7.5-9.9m" : "10.0m+");
  const positionName = (position: number) => ({ 1: "GK", 2: "DEF", 3: "MID", 4: "FWD" } as Record<number, string>)[position] || String(position);

  const summarise = (key: (sample: any) => string) => {
    const groups = new Map<string, { predicted: number; actual: number; n: number }>();
    for (const sample of test) {
      const prediction = predictFeaturePoints(models.get(sample.position) as Model, sample);
      const entry = groups.get(key(sample)) || { predicted: 0, actual: 0, n: 0 };
      entry.predicted += prediction;
      entry.actual += sample.target;
      entry.n += 1;
      groups.set(key(sample), entry);
    }
    const out: Record<string, any> = {};
    for (const [label, entry] of groups) {
      out[label] = {
        rows: entry.n,
        bias: Math.round((entry.predicted / entry.n - entry.actual / entry.n) * 1000) / 1000,
        predictedMean: Math.round((entry.predicted / entry.n) * 1000) / 1000,
        actualMean: Math.round((entry.actual / entry.n) * 1000) / 1000,
      };
    }
    return out;
  };

  console.log(
    JSON.stringify(
      {
        trainSeasons,
        testSeason,
        by_position: summarise((sample) => positionName(sample.position)),
        by_price: summarise((sample) => bracket(sample.features.price)),
        by_position_and_price: summarise((sample) => `${positionName(sample.position)} ${bracket(sample.features.price)}`),
      },
      null,
      2
    )
  );
}

main();
