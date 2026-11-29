/**
 * Is there a better captain than "highest projection"?
 *
 * The captain is the only slot where the choice is one player out of a handful
 * of good ones. This fits a second model on exactly that decision: for every
 * gameweek of the training seasons, take the eight players the main projection
 * likes most, and learn which of them actually scored. Then, on a held-out
 * season, compare the captain it picks with the one the main projection picks.
 *
 * Run: npx tsx scripts/captain_study.ts
 */

import { FEATURE_NAMES } from "../services/feature_projection";
import { buildSamples, fitFeatureModel, predictFeaturePoints, type Model } from "./feature_study";

const TRAIN = ["2022-23", "2023-24"];
const TEST = "2024-25";

function vectorOf(sample: any): number[] {
  return FEATURE_NAMES.map((name) => Number(sample.features[name]) || 0);
}

function ridge(rows: number[][], targets: number[], lambda = 2): number[] {
  const dim = rows[0].length + 1;
  const design = rows.map((row) => [1, ...row]);
  const xtx: number[][] = Array.from({ length: dim }, () => new Array(dim).fill(0));
  const xty = new Array(dim).fill(0);
  for (let i = 0; i < design.length; i += 1) {
    for (let a = 0; a < dim; a += 1) {
      xty[a] += design[i][a] * targets[i];
      for (let b = 0; b < dim; b += 1) xtx[a][b] += design[i][a] * design[i][b];
    }
  }
  for (let a = 1; a < dim; a += 1) xtx[a][a] += lambda;
  const matrix = xtx.map((row, index) => [...row, xty[index]]);
  for (let col = 0; col < dim; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < dim; row += 1) if (Math.abs(matrix[row][col]) > Math.abs(matrix[pivot][col])) pivot = row;
    [matrix[col], matrix[pivot]] = [matrix[pivot], matrix[col]];
    const lead = matrix[col][col] || 1e-9;
    for (let j = col; j <= dim; j += 1) matrix[col][j] /= lead;
    for (let row = 0; row < dim; row += 1) {
      if (row === col) continue;
      const factor = matrix[row][col];
      for (let j = col; j <= dim; j += 1) matrix[row][j] -= factor * matrix[col][j];
    }
  }
  return matrix.map((row) => row[dim]);
}

function main(): void {
  const train = TRAIN.flatMap(buildSamples);
  const test = buildSamples(TEST);

  const group = (samples: any[]) => {
    const map = new Map<number, any[]>();
    for (const sample of samples) map.set(sample.position, [...(map.get(sample.position) || []), sample]);
    return map;
  };
  const models = new Map<number, Model>();
  for (const [position, samples] of group(train)) models.set(position, fitFeatureModel(samples as any));
  const project = (sample: any) => predictFeaturePoints(models.get(sample.position) as Model, sample);

  const byGw = new Map<string, any[]>();
  for (const sample of train) {
    const key = `${sample.season}-${sample.gw}`;
    byGw.set(key, [...(byGw.get(key) || []), sample]);
  }
  const rows: number[][] = [];
  const targets: number[] = [];
  for (const samples of byGw.values()) {
    const shortlist = samples
      .map((sample) => ({ sample, projection: project(sample) }))
      .sort((a, b) => b.projection - a.projection)
      .slice(0, 8);
    for (const entry of shortlist) {
      rows.push(vectorOf(entry.sample));
      targets.push(entry.sample.target);
    }
  }
  const weights = ridge(rows, targets);
  const captainScore = (sample: any) => {
    const vector = [1, ...vectorOf(sample)];
    let value = 0;
    for (let i = 0; i < vector.length; i += 1) value += weights[i] * vector[i];
    return value;
  };

  const testByGw = new Map<string, any[]>();
  for (const sample of test) {
    const key = String(sample.gw);
    testByGw.set(key, [...(testByGw.get(key) || []), sample]);
  }
  let mainTotal = 0;
  let captainTotal = 0;
  let weeks = 0;
  for (const samples of testByGw.values()) {
    if (samples.length < 40) continue;
    const shortlist = samples
      .map((sample) => ({ sample, projection: project(sample) }))
      .sort((a, b) => b.projection - a.projection)
      .slice(0, 8);
    const byMain = shortlist.reduce((best, entry) => (entry.projection > best.projection ? entry : best), shortlist[0]);
    const byCaptainModel = shortlist.reduce((best, entry) => (captainScore(entry.sample) > captainScore(best.sample) ? entry : best), shortlist[0]);
    mainTotal += byMain.sample.target;
    captainTotal += byCaptainModel.sample.target;
    weeks += 1;
  }
  console.log(
    JSON.stringify(
      {
        trainSeasons: TRAIN,
        testSeason: TEST,
        gameweeks: weeks,
        mainProjection: { captainPointsPerWeek: Math.round((mainTotal / weeks) * 100) / 100, seasonTotal: Math.round((mainTotal / weeks) * 38) },
        captainModel: { captainPointsPerWeek: Math.round((captainTotal / weeks) * 100) / 100, seasonTotal: Math.round((captainTotal / weeks) * 38) },
        trainingRows: rows.length,
      },
      null,
      2
    )
  );
}

main();
