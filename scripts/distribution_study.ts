/**
 * Do the floor / ceiling / P(10+) numbers mean anything?
 *
 * Builds the distribution for every player before every gameweek of a held-out
 * season, then checks it against what actually happened: the Brier score of the
 * P(10+) call against always predicting the season's base rate, calibration in
 * ten buckets, and whether the ordering by P(10+) beats ordering by expected
 * points at finding the players who actually return.
 *
 * Everything is point in time: the distribution for gameweek g reads rows before
 * g only, and the positional fallback is built from seasons other than the one
 * being scored.
 *
 * Run: npx tsx scripts/distribution_study.ts [testSeason]
 */

import fs from "node:fs";
import { loadSeason } from "./simulate_seasons";
import { expectedFromModel, teamFormOf } from "./feature_study";
import {
  buildPointsDistribution,
  scoreTenPlus,
  type PointsOutcome,
} from "../services/points_distribution";

const PREVIOUS: Record<string, string> = {
  "2022-23": "2021-22",
  "2023-24": "2022-23",
  "2024-25": "2023-24",
};

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function spearman(a: number[], b: number[]): number {
  const rank = (values: number[]) => {
    const order = values.map((value, index) => ({ value, index })).sort((x, y) => x.value - y.value);
    const ranks = new Array(values.length).fill(0);
    order.forEach((entry, position) => {
      ranks[entry.index] = position + 1;
    });
    return ranks;
  };
  const ra = rank(a);
  const rb = rank(b);
  const ma = mean(ra);
  const mb = mean(rb);
  let numerator = 0;
  let da = 0;
  let db = 0;
  for (let index = 0; index < ra.length; index += 1) {
    numerator += (ra[index] - ma) * (rb[index] - mb);
    da += (ra[index] - ma) ** 2;
    db += (rb[index] - mb) ** 2;
  }
  return da === 0 || db === 0 ? 0 : numerator / Math.sqrt(da * db);
}

/** Positional fallback distributions from seasons other than the scored one. */
function priorByPosition(seasons: string[]): Map<number, PointsOutcome[]> {
  const buckets = new Map<number, Map<number, number>>();
  for (const season of seasons) {
    const dataset = loadSeason(season, PREVIOUS[season] || null);
    for (const [id, player] of dataset.players) {
      for (const row of dataset.history.get(id) || []) {
        if (!(Number(row.round) > 0)) continue;
        if (Number(row.minutes) <= 0) continue;
        const points = Number(row.total_points) || 0;
        const bucket = buckets.get(player.position) || new Map<number, number>();
        bucket.set(points, (bucket.get(points) || 0) + 1);
        buckets.set(player.position, bucket);
      }
    }
  }
  const out = new Map<number, PointsOutcome[]>();
  for (const [position, bucket] of buckets) {
    const total = [...bucket.values()].reduce((sum, count) => sum + count, 0);
    out.set(
      position,
      [...bucket.entries()].map(([points, count]) => ({ points, probability: count / total }))
    );
  }
  return out;
}

/** P(10+) predictions for every player-gameweek of one season. */
function collectSeason(season: string, modelPath: string, priors: Map<number, PointsOutcome[]>) {
  const dataset = loadSeason(season, PREVIOUS[season] || null);
  const lastGw = Math.max(...[...dataset.live.keys()]);
  const file = JSON.parse(fs.readFileSync(modelPath, "utf8"));
  const models = new Map<number, any>();
  for (const [position, model] of Object.entries(file.models)) models.set(Number(position), model);
  const form = teamFormOf(season);
  const out: Array<{ probability: number; hit: boolean; actual: number; modelExpected: number }> = [];
  for (let gw = 2; gw <= lastGw; gw += 1) {
    const modelExpected = expectedFromModel(dataset, gw, models, form, (d, g) => new Map());
    for (const [id, player] of dataset.players) {
      const actual = dataset.live.get(gw)?.get(id);
      if (!actual) continue;
      const anchored = buildPointsDistribution({
        history: dataset.history.get(id) || [],
        gw,
        prior: priors.get(player.position) || null,
        meanAnchor: modelExpected.get(id) ?? null,
      });
      out.push({
        probability: anchored.p10plus,
        hit: actual.points >= 10,
        actual: actual.points,
        modelExpected: modelExpected.get(id) ?? 0,
      });
    }
  }
  return out;
}

async function main() {
  const testSeason = process.argv[2] || "2024-25";
  const trainSeasons = Object.keys(PREVIOUS).filter((season) => season !== testSeason);
  const dataset = loadSeason(testSeason, PREVIOUS[testSeason] || null);
  const lastGw = Math.max(...[...dataset.live.keys()]);
  const priors = priorByPosition(trainSeasons);

  // The fitted projection, used as the anchor for the distribution's centre.
  // Each season gets the model trained on the other two, so nothing is scored on
  // a season it was fitted on.
  const modelFor = (season: string) => {
    const path = season === "2024-25" ? "models/feature_model.json" : `models/feature_model_test_${season}.json`;
    const file = JSON.parse(fs.readFileSync(path, "utf8"));
    const map = new Map<number, any>();
    for (const [position, model] of Object.entries(file.models)) map.set(Number(position), model);
    return map;
  };
  const models = modelFor(testSeason);
  const form = teamFormOf(testSeason);

  const predictions: Array<{ probability: number; hit: boolean }> = [];
  const anchoredPredictions: Array<{ probability: number; hit: boolean }> = [];
  const blankPredictions: Array<{ probability: number; hit: boolean }> = [];
  const anchoredBlankPredictions: Array<{ probability: number; hit: boolean }> = [];
  const captainComparison: Array<{ size: number; byExpected: number; byTenPlus: number; byCeiling: number; best: number }> = [];
  const buckets = new Map<number, { predicted: number[]; hits: number[] }>();
  const correlations: Array<{ gw: number; p10: number; expected: number }> = [];
  let usedPlayerBasis = 0;
  let usedPriorBasis = 0;

  for (let gw = 2; gw <= lastGw; gw += 1) {
    const modelExpected = expectedFromModel(dataset, gw, models, form, (d, g) => new Map());
    const candidates: Array<{ id: number; modelExpected: number; p10plus: number; ceiling: number; actual: number }> = [];
    const p10Values: number[] = [];
    const expectedValues: number[] = [];
    const actualValues: number[] = [];
    for (const [id, player] of dataset.players) {
      const actual = dataset.live.get(gw)?.get(id);
      if (!actual) continue;
      const priorWeight = Number(process.env.PRIOR_WEIGHT || 0);
      const distribution = buildPointsDistribution({
        history: dataset.history.get(id) || [],
        gw,
        prior: priors.get(player.position) || null,
        priorWeight,
      });
      const anchored = buildPointsDistribution({
        history: dataset.history.get(id) || [],
        gw,
        prior: priors.get(player.position) || null,
        meanAnchor: modelExpected.get(id) ?? null,
        priorWeight,
      });
      anchoredPredictions.push({ probability: anchored.p10plus, hit: actual.points >= 10 });
      blankPredictions.push({ probability: distribution.pleq2, hit: actual.points <= 2 });
      anchoredBlankPredictions.push({ probability: anchored.pleq2, hit: actual.points <= 2 });
      if (distribution.basis === "none") continue;
      if (distribution.basis === "player") usedPlayerBasis += 1;
      else usedPriorBasis += 1;
      predictions.push({ probability: distribution.p10plus, hit: actual.points >= 10 });
      const bucket = Math.min(9, Math.floor(distribution.p10plus * 10));
      const entry = buckets.get(bucket) || { predicted: [], hits: [] };
      entry.predicted.push(distribution.p10plus);
      entry.hits.push(actual.points >= 10 ? 1 : 0);
      buckets.set(bucket, entry);
      p10Values.push(distribution.p10plus);
      expectedValues.push(distribution.expected);
      actualValues.push(actual.points);
      candidates.push({
        id,
        modelExpected: modelExpected.get(id) ?? 0,
        p10plus: anchored.p10plus,
        ceiling: anchored.ceiling,
        actual: actual.points,
      });
    }
    // The captain decision is made on a shortlist, not on the whole population:
    // the best few players by projected points. Which rule picks best from that
    // shortlist is the question the armband actually asks.
    for (const size of [5, 20]) {
      const shortlist = [...candidates].sort((a, b) => b.modelExpected - a.modelExpected).slice(0, size);
      if (shortlist.length < size) continue;
      const pick = (score: (entry: (typeof shortlist)[number]) => number) =>
        shortlist.reduce((best, entry) => (score(entry) > score(best) ? entry : best), shortlist[0]);
      captainComparison.push({
        size,
        byExpected: pick((entry) => entry.modelExpected).actual,
        byTenPlus: pick((entry) => entry.p10plus).actual,
        byCeiling: pick((entry) => entry.ceiling).actual,
        best: Math.max(...shortlist.map((entry) => entry.actual)),
      });
    }

    if (p10Values.length > 20) {
      correlations.push({
        gw,
        p10: Math.round(spearman(p10Values, actualValues) * 1000) / 1000,
        expected: Math.round(spearman(expectedValues, actualValues) * 1000) / 1000,
      });
    }
  }

  const calibration = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bucket, entry]) => ({
      bucket: `${bucket * 10}-${bucket * 10 + 10}%`,
      samples: entry.predicted.length,
      meanPredicted: Math.round(mean(entry.predicted) * 1000) / 1000,
      observed: Math.round(mean(entry.hits) * 1000) / 1000,
    }));

  // Calibrate the ceiling probability on seasons other than the scored one: one
  // scale factor, chosen to minimise the Brier score there, then applied blind.
  let calibrationFactor = 1;
  let fittedOn: Array<{ season: string; brier: number; factor: number }> = [];
  if (!process.argv.includes("--no-fit")) {
    const candidates = [1, 1.5, 2, 2.5, 3, 4, 5];
    const scores = new Map<number, number>(candidates.map((factor) => [factor, 0]));
    let total = 0;
    for (const season of trainSeasons) {
      const path = season === "2024-25" ? "models/feature_model.json" : `models/feature_model_test_${season}.json`;
      const rows = collectSeason(season, path, priors);
      total += rows.length;
      for (const factor of candidates) {
        const scaled = rows.map((row) => ({ probability: Math.min(1, row.probability * factor), hit: row.hit }));
        scores.set(factor, (scores.get(factor) || 0) + scoreTenPlus(scaled).brier * rows.length);
      }
    }
    let bestFactor = 1;
    let bestScore = Infinity;
    for (const factor of candidates) {
      const value = (scores.get(factor) || 0) / Math.max(1, total);
      if (value < bestScore) {
        bestScore = value;
        bestFactor = factor;
      }
    }
    calibrationFactor = bestFactor;
    fittedOn = trainSeasons.map((season) => ({
      season,
      brier: Math.round(((scores.get(bestFactor) || 0) / Math.max(1, total)) * 10000) / 10000,
      factor: bestFactor,
    }));
  }

  const calibratedPredictions = anchoredPredictions.map((row) => ({
    probability: Math.min(1, row.probability * calibrationFactor),
    hit: row.hit,
  }));

  console.log(
    JSON.stringify(
      {
        testSeason,
        trainSeasons,
        basis: { player: usedPlayerBasis, position_prior: usedPriorBasis },
        tenPlus: scoreTenPlus(predictions),
        tenPlusAnchored: scoreTenPlus(anchoredPredictions),
        tenPlusCalibrated: { ...scoreTenPlus(calibratedPredictions), factor: calibrationFactor, fittedOn },
        blank: scoreTenPlus(blankPredictions),
        blankAnchored: scoreTenPlus(anchoredBlankPredictions),
        calibration,
        captainShortlist: [5, 20].map((size) => {
          const rows = captainComparison.filter((row) => row.size === size);
          const average = (pick: (row: (typeof rows)[number]) => number) =>
            Math.round(mean(rows.map(pick)) * 100) / 100;
          return {
            shortlistSize: size,
            gameweeks: rows.length,
            meanByExpected: average((row) => row.byExpected),
            meanByTenPlus: average((row) => row.byTenPlus),
            meanByCeiling: average((row) => row.byCeiling),
            meanBestInShortlist: average((row) => row.best),
          };
        }),
        rankCorrelation: {
          meanByP10: Math.round(mean(correlations.map((row) => row.p10)) * 1000) / 1000,
          meanByExpected: Math.round(mean(correlations.map((row) => row.expected)) * 1000) / 1000,
          gameweeks: correlations.length,
        },
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
