/**
 * Does defensive contribution actually predict points, now that a season of it
 * exists? 2025-26 is the first season with the column, so the only honest test
 * is inside that season: train on its early gameweeks, score its later ones.
 * Nothing here reads a gameweek before it is predicted.
 *
 * Run: npx tsx scripts/dc_study.ts [season] [splitGw]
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
}

function candidates(history: Array<Record<string, any>>, gw: number, position: number): Record<string, number> {
  const before = history.filter((row) => Number(row.round) < gw);
  const last3 = before.slice(-3);
  const last5 = before.slice(-5);
  const last = before[before.length - 1];
  const per90 = (rows: Array<Record<string, any>>, field: string) => {
    const minutes = rows.reduce((sum, row) => sum + Number(row.minutes || 0), 0);
    const total = rows.reduce((sum, row) => sum + Number(row[field] || 0), 0);
    return minutes > 0 ? (total / minutes) * 90 : 0;
  };
  const perGame = (rows: Array<Record<string, any>>, field: string) => (rows.length ? mean(rows.map((row) => Number(row[field] || 0))) : 0);
  // The published scoring rule: two points for ten or more defensive actions as
  // a defender, twelve or more as a midfielder or forward.
  const threshold = (position: number) => (position === 2 ? 10 : 12);
  const cleared = (rows: Array<Record<string, any>>, position: number) =>
    rows.filter((row) => Number(row.defensive_contribution || 0) >= threshold(position)).length;
  const played = last5.filter((row) => Number(row.minutes || 0) > 0);
  return {
    dc90_5: per90(last5, "defensive_contribution"),
    dcLast: last ? Number(last.defensive_contribution || 0) : 0,
    dcPerGame5: perGame(last5, "defensive_contribution"),
    dcHitRate5: played.length ? cleared(played, position) / played.length : 0,
    dcPointsExpected5: played.length ? (2 * cleared(played, position)) / played.length : 0,
    cbi90_5: per90(last5, "clearances_blocks_interceptions"),
    recoveries90_5: per90(last5, "recoveries"),
    tackles90_5: per90(last5, "tackles"),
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
      rows.push({ gw, position: player.position, target: actual.points, features: { ...features, ...candidates(dataset.history.get(id) || [], gw, player.position) } });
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

function evaluate(rows: Row[], score: (row: Row) => number, position?: number) {
  const byGw = new Map<number, Row[]>();
  for (const row of rows) {
    if (position && row.position !== position) continue;
    byGw.set(row.gw, [...(byGw.get(row.gw) || []), row]);
  }
  const correlations: number[] = [];
  const tops: number[] = [];
  const errors: number[] = [];
  for (const group of byGw.values()) {
    if (group.length < 10) continue;
    const predicted = group.map(score);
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
  const season = process.argv[2] || "2025-26";
  const split = Number(process.argv[3] || 20);
  const rows = buildRows(season);
  const train = rows.filter((row) => row.gw <= split);
  const test = rows.filter((row) => row.gw > split);
  console.log(`${season}: train GW6-${split} (${train.length} rows), test GW${split + 1}+ (${test.length} rows)`);

  const names = ["dc90_5", "dcLast", "dcPerGame5", "dcHitRate5", "dcPointsExpected5", "cbi90_5", "recoveries90_5", "tackles90_5"];
  console.log("\nUNIVARIATE on the test gameweeks, by position (1 GK, 2 DEF, 3 MID, 4 FWD)");
  for (const name of names) {
    const cells = [1, 2, 3, 4].map((position) => {
      const byGw = new Map<number, Row[]>();
      for (const row of test.filter((item) => item.position === position)) byGw.set(row.gw, [...(byGw.get(row.gw) || []), row]);
      const values = [...byGw.values()].filter((group) => group.length >= 10).map((group) => spearman(group.map((row) => row.features[name] ?? 0), group.map((row) => row.target)));
      return `${mean(values).toFixed(3)}`;
    });
    console.log(`  ${name.padEnd(16)} GK ${cells[0]}  DEF ${cells[1]}  MID ${cells[2]}  FWD ${cells[3]}`);
  }

  const base = [...FEATURE_NAMES] as string[];
  const baseline = evaluate(test, fit(train, base));
  console.log(`\nBASELINE: ${JSON.stringify(baseline)}`);
  for (const position of [2, 3, 4]) {
    console.log(`  by position ${position}: ${JSON.stringify(evaluate(test, fit(train, base), position))}`);
  }
  console.log("\nADD ONE (refit with the defensive-contribution stat added)");
  for (const name of names) {
    const overall = evaluate(test, fit(train, [...base, name]));
    const byPosition = [2, 3, 4].map((position) => `${position}:${JSON.stringify(evaluate(test, fit(train, [...base, name]), position))}`);
    console.log(`  ${name}: ${JSON.stringify(overall)}  |  ${byPosition.join("  ")}`);
  }
}

/**
 * The test that matters for the live app: the model is fitted on seasons that
 * had no defensive-contribution points at all, then asked to predict a season
 * where defenders collect two points for ten defensive actions. A fitted weight
 * cannot learn that from zero. So pay it as a rule: two points times the share
 * of his recent matches where he cleared the threshold.
 */
function structural() {
  const train = ["2022-23", "2023-24"].flatMap(buildRows);
  const rows = buildRows("2025-26").filter((row) => row.gw >= 21);
  const base = [...FEATURE_NAMES] as string[];
  const plain = fit(train, base);
  const scored = (row: Row) => plain(row) + (row.position === 1 ? 0 : row.features.dcPointsExpected5);
  const bias = (score: (row: Row) => number, position?: number) => {
    const subset = position ? rows.filter((row) => row.position === position) : rows;
    return Math.round(mean(subset.map((row) => score(row) - row.target)) * 100) / 100;
  };
  console.log("\nSTRUCTURAL DC (trained on 2022-23+2023-24, scored on 2025-26 GW21+)");
  console.log(`  plain:      ${JSON.stringify(evaluate(rows, plain))}  bias ${bias(plain)}`);
  console.log(`  with DC:    ${JSON.stringify(evaluate(rows, scored))}  bias ${bias(scored)}`);
  for (const position of [1, 2, 3, 4]) {
    console.log(`  position ${position}: plain ${JSON.stringify(evaluate(rows, plain, position))} bias ${bias(plain, position)} -> with DC ${JSON.stringify(evaluate(rows, scored, position))} bias ${bias(scored, position)}`);
  }
}

main();
structural();
