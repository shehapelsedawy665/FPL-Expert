/**
 * Recency weighting: should the model care more about the newer training season?
 *
 * Fitted on 2022-23 and 2023-24 with the later season weighted up, scored on
 * 2024-25 and 2025-26, neither of which the fit sees. If recency is worth
 * anything the held-out seasons should improve as the weight rises, and stop
 * improving before it becomes overfitting.
 *
 * Run: npx tsx scripts/recency_study.ts
 */

import { buildSamples, fitFeatureModel, predictFeaturePoints, type Model } from "./feature_study";

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

function rank(values: number[]): number[] {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
  const out = new Array(values.length).fill(0);
  let index = 0;
  while (index < order.length) {
    let end = index;
    while (end + 1 < order.length && order[end + 1].value === order[index].value) end += 1;
    const average = (index + end) / 2 + 1;
    for (let position = index; position <= end; position += 1) out[order[position].index] = average;
    index = end + 1;
  }
  return out;
}

function spearman(a: number[], b: number[]): number {
  if (a.length < 3) return 0;
  const ra = rank(a);
  const rb = rank(b);
  const ma = mean(ra);
  const mb = mean(rb);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < ra.length; i += 1) {
    num += (ra[i] - ma) * (rb[i] - mb);
    da += (ra[i] - ma) ** 2;
    db += (rb[i] - mb) ** 2;
  }
  return da === 0 || db === 0 ? 0 : num / Math.sqrt(da * db);
}

function evaluate(rows: any[], models: Map<number, Model>) {
  const byGw = new Map<string, any[]>();
  for (const row of rows) byGw.set(`${row.season}-${row.gw}`, [...(byGw.get(`${row.season}-${row.gw}`) || []), row]);
  const correlations: number[] = [];
  const tops: number[] = [];
  const errors: number[] = [];
  for (const group of byGw.values()) {
    if (group.length < 20) continue;
    const predicted = group.map((row) => predictFeaturePoints(models.get(row.position) as Model, row));
    correlations.push(spearman(predicted, group.map((row) => row.target)));
    group.forEach((row, index) => errors.push(Math.abs(predicted[index] - row.target)));
    const order = group.map((row, index) => ({ row, value: predicted[index] })).sort((a, b) => b.value - a.value);
    tops.push(mean(order.slice(0, 15).map((entry) => entry.row.target)));
  }
  return {
    correlation: Math.round(mean(correlations) * 1000) / 1000,
    mae: Math.round(mean(errors) * 100) / 100,
    top15: Math.round(mean(tops) * 100) / 100,
  };
}

function main() {
  const older = buildSamples("2022-23");
  const newer = buildSamples("2023-24");
  const tests = { "2024-25": buildSamples("2024-25"), "2025-26": buildSamples("2025-26") };
  for (const weight of [1, 2, 3, 5, 8]) {
    const train = [...older, ...newer];
    const models = new Map<number, Model>();
    for (const position of [1, 2, 3, 4]) {
      const rows = train.filter((row) => row.position === position);
      models.set(
        position,
        fitFeatureModel(rows as any, 1, (sample: any) => (sample.season === "2023-24" ? weight : 1))
      );
    }
    const line = Object.entries(tests).map(([season, rows]) => `${season} ${JSON.stringify(evaluate(rows, models))}`);
    console.log(`weight ${weight}: ${line.join("  |  ")}`);
  }
}

main();
