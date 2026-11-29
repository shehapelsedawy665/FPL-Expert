/**
 * Which per-player statistics actually carry signal for next-gameweek points?
 *
 * Two questions, both answered on held-out seasons:
 *   1. Univariate: how much rank information does each shipped feature hold on
 *      its own, measured against the gameweek it is meant to predict.
 *   2. Multivariate: refit the model with one feature dropped, and separately
 *      with one candidate statistic added, and see what the held-out season says.
 *
 * Every feature and candidate reads only rows before the gameweek being
 * predicted. Nothing in this file looks at the gameweek it predicts.
 *
 * Run: npx tsx scripts/stat_study.ts [trainSeasons] [testSeason]
 */

import { loadSeason } from "./simulate_seasons";
import { featuresBefore, teamFormOf } from "./feature_study";
import { FEATURE_NAMES, type FeatureName } from "../services/feature_projection";

const PREVIOUS: Record<string, string> = {
  "2022-23": "2021-22",
  "2023-24": "2022-23",
  "2024-25": "2023-24",
};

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

interface Row {
  gw: number;
  position: number;
  target: number;
  features: Record<string, number>;
}

/** Candidate statistics the shipped feature list does not carry. Point-in-time. */
function candidates(history: Array<Record<string, any>>, gw: number, fixtures: number): Record<string, number> {
  const before = history.filter((row) => Number(row.round) < gw);
  const last3 = before.slice(-3);
  const last5 = before.slice(-5);
  const per90 = (rows: Array<Record<string, any>>, field: string) => {
    const minutes = rows.reduce((sum, row) => sum + Number(row.minutes || 0), 0);
    const total = rows.reduce((sum, row) => sum + Number(row[field] || 0), 0);
    return minutes > 0 ? (total / minutes) * 90 : 0;
  };
  const last = before[before.length - 1];
  const priorFive = before.slice(-6, -1);
  const points5 = last5.map((row) => Number(row.total_points || 0));
  const pointsMean = mean(points5);
  const pointsSd = Math.sqrt(mean(points5.map((value) => (value - pointsMean) ** 2)));
  const selected = before.map((row) => Number(row.selected || 0));
  return {
    xgi90_3: per90(last3, "expected_goal_involvements"),
    bps90_3: per90(last3, "bps"),
    pointsSd5: pointsSd,
    minutesTrend: last ? Number(last.minutes || 0) - mean(priorFive.map((row) => Number(row.minutes || 0))) : 0,
    startRate3: last3.length ? last3.filter((row) => Number(row.starts || 0) > 0).length / last3.length : 0,
    goalInvolvement90_5: per90(last5, "goals_scored") + per90(last5, "assists"),
    selectedChange1: selected.length >= 2 ? selected[selected.length - 1] - selected[selected.length - 2] : 0,
    fixtureCount: fixtures,
  };
}

function buildRows(season: string): Row[] {
  const dataset = loadSeason(season, PREVIOUS[season] || null);
  const form = teamFormOf(season);
  const lastGw = Math.max(...[...dataset.live.keys()]);
  const rows: Row[] = [];
  for (const [id, player] of dataset.players) {
    for (let gw = 6; gw <= lastGw; gw += 1) {
      const features = featuresBefore(dataset, id, player, gw, form);
      const actual = dataset.live.get(gw)?.get(id);
      if (!features || !actual) continue;
      const slots = dataset.fixturesByTeamGw.get(`${player.team}-${gw}`) || [];
      rows.push({
        gw,
        position: player.position,
        target: actual.points,
        features: { ...features, ...candidates(dataset.history.get(id) || [], gw, slots.length) },
      });
    }
  }
  return rows;
}

function fit(rows: Row[], names: string[], lambda = 1) {
  const means = names.map((name) => mean(rows.map((row) => row.features[name] ?? 0)));
  const sds = names.map((name, index) => {
    const variance = mean(rows.map((row) => ((row.features[name] ?? 0) - means[index]) ** 2));
    return Math.sqrt(variance) || 1;
  });
  const design = rows.map((row) => [1, ...names.map((name, index) => ((row.features[name] ?? 0) - means[index]) / sds[index])]);
  const dim = names.length + 1;
  const xtx: number[][] = Array.from({ length: dim }, () => new Array(dim).fill(0));
  const xty = new Array(dim).fill(0);
  for (const row of rows) {
    const vector = design[rows.indexOf(row)];
    for (let i = 0; i < dim; i += 1) {
      xty[i] += vector[i] * row.target;
      for (let j = 0; j < dim; j += 1) xtx[i][j] += vector[i] * vector[j];
    }
  }
  for (let i = 1; i < dim; i += 1) xtx[i][i] += lambda;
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
  return (row: Row) =>
    coefficients[0] +
    names.reduce((sum, name, index) => sum + coefficients[index + 1] * (((row.features[name] ?? 0) - means[index]) / sds[index]), 0);
}

function evaluate(test: Row[], score: (row: Row) => number) {
  const byGw = new Map<number, Row[]>();
  for (const row of test) byGw.set(row.gw, [...(byGw.get(row.gw) || []), row]);
  const correlations: number[] = [];
  const tops: number[] = [];
  const errors: number[] = [];
  for (const group of byGw.values()) {
    const predicted = group.map(score);
    correlations.push(spearman(predicted, group.map((row) => row.target)));
    group.forEach((row, index) => errors.push(Math.abs(predicted[index] - row.target)));
    const order = group.map((row, index) => ({ row, value: predicted[index] })).sort((a, b) => b.value - a.value);
    tops.push(mean(order.slice(0, 15).map((entry) => entry.row.target)));
  }
  return {
    rankCorrelation: Math.round(mean(correlations) * 1000) / 1000,
    mae: Math.round(mean(errors) * 100) / 100,
    top15: Math.round(mean(tops) * 100) / 100,
  };
}

function main() {
  const trainSeasons = (process.argv[2] || "2022-23,2023-24").split(",");
  const testSeason = process.argv[3] || "2024-25";
  const train = trainSeasons.flatMap(buildRows);
  const test = buildRows(testSeason);
  console.log(`${train.length} train rows (${trainSeasons.join("+")}), ${test.length} test rows (${testSeason})`);

  // 1. Univariate rank information on the held-out season.
  const univariate = [...FEATURE_NAMES, "xgi90_3", "bps90_3", "pointsSd5", "minutesTrend", "startRate3", "goalInvolvement90_5", "selectedChange1", "fixtureCount"]
    .map((name) => {
      const byGw = new Map<number, Row[]>();
      for (const row of test) byGw.set(row.gw, [...(byGw.get(row.gw) || []), row]);
      const values = [...byGw.values()].map((group) =>
        spearman(group.map((row) => row.features[name] ?? 0), group.map((row) => row.target))
      );
      return { name, shipped: (FEATURE_NAMES as readonly string[]).includes(name), heldOutRankCorrelation: Math.round(mean(values) * 1000) / 1000 };
    })
    .sort((a, b) => Math.abs(b.heldOutRankCorrelation) - Math.abs(a.heldOutRankCorrelation));
  console.log("\nUNIVARIATE (held-out per-gameweek Spearman vs points)");
  for (const item of univariate) console.log(`  ${item.heldOutRankCorrelation.toFixed(3).padStart(7)}  ${item.name}${item.shipped ? "" : "  (candidate)"}`);

  // 2. Multivariate: drop one shipped feature, add one candidate, one at a time.
  const baseNames = [...FEATURE_NAMES] as string[];
  const baseline = evaluate(test, fit(train, baseNames));
  console.log(`\nBASELINE (all ${baseNames.length} shipped features): ${JSON.stringify(baseline)}`);

  console.log("\nDROP ONE (refit without the feature, evaluated held-out)");
  const drops = baseNames.map((name) => {
    const score = evaluate(test, fit(train, baseNames.filter((other) => other !== name)));
    return { name, ...score, maeDelta: Math.round((score.mae - baseline.mae) * 100) / 100, top15Delta: Math.round((score.top15 - baseline.top15) * 100) / 100, corrDelta: Math.round((score.rankCorrelation - baseline.rankCorrelation) * 1000) / 1000 };
  });
  for (const item of drops.filter((item) => item.maeDelta <= 0 || item.top15Delta > 0 || item.corrDelta > 0)) {
    console.log(`  ${item.name}: mae ${item.mae} (${item.maeDelta >= 0 ? "+" : ""}${item.maeDelta}), corr ${item.rankCorrelation} (${item.corrDelta >= 0 ? "+" : ""}${item.corrDelta}), top15 ${item.top15} (${item.top15Delta >= 0 ? "+" : ""}${item.top15Delta})`);
  }
  const dropsThatHurt = drops.filter((item) => item.maeDelta < 0).sort((a, b) => a.maeDelta - b.maeDelta);
  console.log(`  features whose removal hurts MAE: ${dropsThatHurt.length ? dropsThatHurt.map((item) => `${item.name} ${item.maeDelta}`).join(", ") : "none"}`);

  console.log("\nADD ONE (refit with the candidate added, evaluated held-out)");
  for (const name of ["xgi90_3", "bps90_3", "pointsSd5", "minutesTrend", "startRate3", "goalInvolvement90_5", "selectedChange1", "fixtureCount"]) {
    const score = evaluate(test, fit(train, [...baseNames, name]));
    console.log(`  ${name}: mae ${score.mae} (${(Math.round((score.mae - baseline.mae) * 100) / 100).toFixed(2)}), corr ${score.rankCorrelation} (${(Math.round((score.rankCorrelation - baseline.rankCorrelation) * 1000) / 1000).toFixed(3)}), top15 ${score.top15} (${(Math.round((score.top15 - baseline.top15) * 100) / 100).toFixed(2)})`);
  }
}

main();
