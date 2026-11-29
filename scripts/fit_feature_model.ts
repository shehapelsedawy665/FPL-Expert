/**
 * Fit the point-in-time feature model on whole seasons and save it.
 *
 * Run: npx tsx scripts/fit_feature_model.ts 2022-23,2023-24 /tmp/feature_model.json
 *
 * The saved model is only ever applied to seasons that are not in the training
 * list, so the evaluation stays out of sample.
 */

import * as fs from "node:fs";
import { buildSamples, fitFeatureModel, Model } from "./feature_study";

function main() {
  const seasons = (process.argv[2] || "2022-23,2023-24").split(",");
  const out = process.argv[3] || "/tmp/feature_model.json";
  const samples = seasons.flatMap((season) => buildSamples(season));

  const byPosition = new Map<number, typeof samples>();
  for (const sample of samples) {
    byPosition.set(sample.position, [...(byPosition.get(sample.position) || []), sample]);
  }
  const models: Record<string, Model> = {};
  for (const [position, group] of byPosition) models[String(position)] = fitFeatureModel(group);

  fs.writeFileSync(
    out,
    JSON.stringify({ trainSeasons: seasons, rows: samples.length, models }, null, 2)
  );
  console.error(`fitted on ${samples.length} rows from ${seasons.join(", ")} -> ${out}`);
}

main();
