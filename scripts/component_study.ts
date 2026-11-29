/**
 * Build expected points out of components instead of one fitted number.
 *
 * Every term is the player's own rate over his last five matches, priced by the
 * current scoring rules, times his expected minutes. The question is whether a
 * component build beats the fitted ridge, or adds to it, on a season the ridge
 * never saw.
 *
 * Run: npx tsx scripts/component_study.ts [season] [splitGw]
 */

import { loadSeason } from "./simulate_seasons";
import { featuresBefore, teamFormOf } from "./feature_study";
import { FEATURE_NAMES } from "../services/feature_projection";

const PREVIOUS: Record<string, string> = { "2022-23": "2021-22", "2023-24": "2022-23", "2024-25": "2023-24", "2025-26": "2024-25" };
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
  components: number;
}

/** Component build under the current scoring rules. */
function componentPoints(features: Record<string, number>, position: number): number {
  const nineties = Math.max(0, features.minutes5) / 90;
  const goalValue = position === 1 ? 6 : position === 2 ? 6 : position === 3 ? 5 : 4;
  const goals = (features.xg90_5 * nineties) * goalValue;
  const assists = (features.xa90_5 * nineties) * 3;
  const cleanSheetValue = position === 1 || position === 2 ? 4 : position === 3 ? 1 : 0;
  const cleanSheets = features.cleanSheetProbability * cleanSheetValue * (features.minutes5 >= 60 ? 1 : 0);
  const saves = (features.saves90_5 * nineties) / 3;
  const conceded = position === 1 || position === 2 ? Math.floor(features.expectedConcededStructural / 2) : 0;
  const bonus = features.bonus90_5 * nineties;
  // Appearance points, which the first version of this build forgot, and which
  // are the largest single term for anyone who plays.
  const appearance = features.minutes5 >= 60 ? 2 : features.minutes5 > 0 ? 1 : 0;
  return Math.max(0, appearance + goals + assists + cleanSheets + saves + bonus - conceded);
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
      rows.push({ gw, position: player.position, target: actual.points, features, components: componentPoints(features, player.position) });
    }
  }
  return rows;
}

function fit(rows: Row[], names: string[], lambda = 1) {
  const means = names.map((name) => mean(rows.map((row) => row.features[name] ?? 0)));
  const sds = names.map((name, index) => Math.sqrt(mean(rows.map((row) => ((row.features[name] ?? 0) - means[index]) ** 2))) || 1);
  const dim = names.length + 1;
  const xtx: number[][] = Array.from({ length: dim }, () => new Array(dim).fill(0));
  const xty = new Array(dim).fill(0);
  for (const row of rows) {
    const vector = [1, ...names.map((name, index) => ((row.features[name] ?? 0) - means[index]) / sds[index])];
    for (let i = 0; i < dim; i += 1) {
      xty[i] += vector[i] * row.target;
      for (let j = 0; j < dim; j += 1) xtx[i][j] += vector[i] * vector[j];
    }
  }
  for (let i = 1; i < dim; i += 1) xtx[i][i] += lambda;
  const matrix = xtx.map((row, index) => [...row, xty[index]]);
  for (let column = 0; column < dim; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < dim; row += 1) if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) pivot = row;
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
    coefficients[0] + names.reduce((sum, name, index) => sum + coefficients[index + 1] * (((row.features[name] ?? 0) - means[index]) / sds[index]), 0);
}

function evaluate(rows: Row[], score: (row: Row) => number) {
  const byGw = new Map<number, Row[]>();
  for (const row of rows) byGw.set(row.gw, [...(byGw.get(row.gw) || []), row]);
  const correlations: number[] = [];
  const tops: number[] = [];
  const errors: number[] = [];
  const bias: number[] = [];
  for (const group of byGw.values()) {
    const predicted = group.map(score);
    correlations.push(spearman(predicted, group.map((row) => row.target)));
    group.forEach((row, index) => {
      errors.push(Math.abs(predicted[index] - row.target));
      bias.push(predicted[index] - row.target);
    });
    const order = group.map((row, index) => ({ row, value: predicted[index] })).sort((a, b) => b.value - a.value);
    tops.push(mean(order.slice(0, 15).map((entry) => entry.row.target)));
  }
  return {
    correlation: Math.round(mean(correlations) * 1000) / 1000,
    mae: Math.round(mean(errors) * 100) / 100,
    bias: Math.round(mean(bias) * 100) / 100,
    top15: Math.round(mean(tops) * 100) / 100,
  };
}

function main() {
  const season = process.argv[2] || "2025-26";
  const split = Number(process.argv[3] || 20);
  const train = ["2022-23", "2023-24"].flatMap(buildRows);
  const rows = buildRows(season).filter((row) => row.gw > split);
  console.log(`${season} GW${split + 1}+ (${rows.length} rows), ridge trained on 2022-23+2023-24`);
  const base = [...FEATURE_NAMES] as string[];
  const ridge = fit(train, base);
  const results: Array<[string, (row: Row) => number]> = [
    ["ridge", ridge],
    ["components only", (row) => row.components],
    ["ridge + components", (row) => ridge(row) + row.components * 0.5],
    ["ridge + components full", (row) => ridge(row) + row.components],
  ];
  for (const [label, score] of results) console.log(`  ${label.padEnd(24)} ${JSON.stringify(evaluate(rows, score))}`);
  for (const position of [1, 2, 3, 4]) {
    const subset = rows.filter((row) => row.position === position);
    console.log(`  position ${position}:`);
    for (const [label, score] of results) console.log(`    ${label.padEnd(24)} ${JSON.stringify(evaluate(subset, score))}`);
  }
}

main();
