/**
 * Is the bookmaker clean-sheet chance worth a slot in the model?
 *
 * Fitted on 2022-23 + 2023-24 with and without it, scored on 2024-25 and
 * 2025-26. Same point-in-time discipline: the odds are the ones priced before
 * kickoff, and the fit never sees the season it is scored on.
 *
 * Run: npx tsx scripts/odds_feature_study.ts
 */

import * as fs from "node:fs";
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

function buildRows(season: string, odds: any): Row[] {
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
      let cleanSheetOdds = 0;
      if (slots.length === 1) {
        const slot = slots[0];
        const key = slot.is_home ? `${player.team}-${slot.opponent}` : `${slot.opponent}-${player.team}`;
        const entry = (odds[season] || {})[key];
        if (entry) cleanSheetOdds = slot.is_home ? entry.homeCS : entry.awayCS;
      }
      rows.push({ gw, position: player.position, target: actual.points, features: { ...features, cleanSheetOdds } });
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
  const groups = new Map<string, Row[]>();
  for (const row of rows) groups.set(`${row.gw}`, [...(groups.get(`${row.gw}`) || []), row]);
  const correlations: number[] = [];
  const tops: number[] = [];
  const errors: number[] = [];
  for (const group of groups.values()) {
    if (group.length < 20) continue;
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
  const odds = JSON.parse(fs.readFileSync("/tmp/odds_cs.json", "utf8"));
  const train = [...buildRows("2022-23", odds), ...buildRows("2023-24", odds)];
  const base = [...FEATURE_NAMES] as string[];
  for (const season of ["2024-25", "2025-26"]) {
    const test = buildRows(season, odds);
    const plain = evaluate(test, fit(train, base));
    const withOdds = evaluate(test, fit(train, [...base, "cleanSheetOdds"]));
    console.log(`${season}: ${test.length} rows`);
    console.log(`  without: ${JSON.stringify(plain)}`);
    console.log(`  with:    ${JSON.stringify(withOdds)}`);
    // Replacement, not addition: drop our own clean-sheet estimate and let the
    // odds stand in for it.
    const replaced = base.filter((name) => !["cleanSheetProbability", "cleanSheetPoints", "expectedConcededStructural"].includes(name));
    console.log(`  odds instead of our estimate: ${JSON.stringify(evaluate(test, fit(train, [...replaced, "cleanSheetOdds"])))}`);
    for (const position of [1, 2]) {
      const subset = test.filter((row) => row.position === position);
      console.log(`  position ${position} without ${JSON.stringify(evaluate(subset, fit(train, base)))} with ${JSON.stringify(evaluate(subset, fit(train, [...base, "cleanSheetOdds"])))}`);
    }
  }
}

main();
