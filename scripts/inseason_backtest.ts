/**
 * Chronological backtest inside the current season, with no leakage.
 *
 * For every target gameweek t from 6 to 11, every model may use only rows with a
 * round below t. The primary model is the ridge fitted on two earlier seasons,
 * which cannot know anything about this season. Against it: a shrinkage blend
 * that also uses what this season has shown so far, and the obvious baselines
 * (last gameweek, season average, last three, last five, xGI only).
 *
 * Run: npx tsx scripts/inseason_backtest.ts
 */

import fs from "node:fs";
import {
  buildFixturesByTeamGw,
  buildTeamForm,
  computeFeatureVector,
  defensiveContributionPoints,
  predictPoints,
  type FeatureModelFile,
} from "../services/feature_projection";
import { bandPrior, seasonPrior } from "../services/xp_engine";

const CACHE_PATH = "/tmp/live_season_cache.json";
const MODEL_PATH = "models/feature_model.json";
const FIRST_TARGET = 6;
const LAST_TARGET = 11;

interface Row {
  gw: number;
  id: number;
  position: number;
  price: number;
  reliability: string;
  models: Record<string, number>;
  actual: number;
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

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
  if (n < 3) return 0;
  const meanA = mean(ra);
  const meanB = mean(rb);
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i += 1) {
    cov += (ra[i] - meanA) * (rb[i] - meanB);
    va += (ra[i] - meanA) ** 2;
    vb += (rb[i] - meanB) ** 2;
  }
  return va === 0 || vb === 0 ? 0 : cov / Math.sqrt(va * vb);
}

function main(): void {
  const cache = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  const modelFile = JSON.parse(fs.readFileSync(MODEL_PATH, "utf8")) as FeatureModelFile;
  const models = new Map<number, any>();
  for (const [position, model] of Object.entries(modelFile.models)) models.set(Number(position), model);

  const players = new Map<number, { name: string; position: number; team: number; price: number }>();
  for (const element of cache.bootstrap.elements || []) {
    players.set(Number(element.id), {
      name: String(element.web_name),
      position: Number(element.element_type),
      team: Number(element.team),
      price: Number(element.now_cost) || 45,
    });
  }

  const rows: Row[] = [];
  for (let gw = FIRST_TARGET; gw <= LAST_TARGET; gw += 1) {
    const pastFixtures = (cache.fixtures || []).filter((fixture: any) => Number(fixture.event) < gw);
    const fixturesByTeamGw = buildFixturesByTeamGw(cache.fixtures || []);
    const teamForm = buildTeamForm(pastFixtures);
    const live = cache.live[String(gw)] || {};

    for (const [id, player] of players) {
      const history = (cache.histories[String(id)] || []).filter((row: any) => Number(row.round) > 0 && Number(row.round) < gw);
      if (history.length < 3) continue;
      const pastRows = cache.past[String(id)] || [];
      const lastSeason = pastRows[pastRows.length - 1] || null;
      const prior = lastSeason
        ? seasonPrior(player.position, player.price, {
            minutes: Number(lastSeason.minutes) || 0,
            xg: Number(lastSeason.expected_goals) || 0,
            xa: Number(lastSeason.expected_assists) || 0,
            bonus: Number(lastSeason.bonus) || 0,
            saves: Number(lastSeason.saves) || 0,
            starts: Number(lastSeason.starts) || 0,
            dc: 0,
            matches: Math.min(38, Math.round((Number(lastSeason.minutes) || 0) / 90)),
          })
        : bandPrior(player.position, player.price);

      const vector = computeFeatureVector({
        history,
        player: { name: player.name, position: player.position, team: player.team, price: player.price },
        gw,
        fixturesByTeamGw,
        teamForm,
        prior,
      });
      if (!vector) continue;

      const dcTerm =
        process.env.FPL_STRUCTURAL_DC === "1"
          ? defensiveContributionPoints(history as Array<Record<string, any>>, player.position, gw)
          : 0;
      const primary = predictPoints(models.get(player.position), vector) + dcTerm;
      const minutesSoFar = history.reduce((sum: number, row: any) => sum + (Number(row.minutes) || 0), 0);
      const pointsSoFar = history.reduce((sum: number, row: any) => sum + (Number(row.total_points) || 0), 0);
      const seasonAverage = pointsSoFar / Math.max(1, history.length);
      const weight = minutesSoFar / (minutesSoFar + 270);
      const blended = (1 - weight) * primary + weight * seasonAverage;

      const last3 = history.slice(-3).map((row: any) => Number(row.total_points) || 0);
      const last5 = history.slice(-5).map((row: any) => Number(row.total_points) || 0);
      const xgOnly = (vector.xgi90_5 * Math.max(0, vector.minutes5)) / 90;

      rows.push({
        gw,
        id,
        position: player.position,
        price: player.price,
        reliability: vector.startShare5 >= 0.8 ? "reliable" : vector.startShare5 >= 0.4 ? "uncertain" : "insufficient",
        models: {
          prior_season_ridge: primary,
          in_season_shrinkage: blended,
          baseline_previous_gw: history.length > 0 ? Number(history[history.length - 1].total_points) || 0 : 0,
          baseline_season_average: seasonAverage,
          baseline_last3: mean(last3),
          baseline_last5: mean(last5),
          baseline_xgi_only: xgOnly,
        },
        actual: Number(live[String(id)]?.points) || 0,
      });
    }
  }

  const names = Object.keys(rows[0].models);
  const metricsFor = (subset: Row[]) => {
    const out: Record<string, any> = {};
    for (const name of names) {
      const predictions = subset.map((row) => row.models[name]);
      const actuals = subset.map((row) => row.actual);
      const errors = predictions.map((value, index) => value - actuals[index]);
      out[name] = {
        mae: Math.round(mean(errors.map(Math.abs)) * 1000) / 1000,
        rmse: Math.round(Math.sqrt(mean(errors.map((error) => error * error))) * 1000) / 1000,
        bias: Math.round(mean(errors) * 1000) / 1000,
        rankCorrelation: Math.round(spearman(predictions, actuals) * 1000) / 1000,
      };
    }
    return out;
  };

  const topAndCaptain = (subset: Row[]) => {
    const out: Record<string, any> = {};
    for (const name of names) {
      let top = 0;
      let captain = 0;
      let weeks = 0;
      for (const gw of [...new Set(subset.map((row) => row.gw))]) {
        const week = subset.filter((row) => row.gw === gw);
        if (week.length < 40) continue;
        const sorted = [...week].sort((a, b) => b.models[name] - a.models[name]);
        top += mean(sorted.slice(0, 15).map((row) => row.actual));
        captain += sorted[0].actual;
        weeks += 1;
      }
      out[name] = {
        topFifteenMean: Math.round((top / Math.max(1, weeks)) * 100) / 100,
        captainMean: Math.round((captain / Math.max(1, weeks)) * 100) / 100,
      };
    }
    return out;
  };

  const byKey = (key: (row: Row) => string) => {
    const groups = new Map<string, Row[]>();
    for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) || []), row]);
    const out: Record<string, any> = {};
    for (const [label, subset] of groups) out[label] = metricsFor(subset);
    return out;
  };

  const positionNames: Record<number, string> = { 1: "GK", 2: "DEF", 3: "MID", 4: "FWD" };
  const priceBracket = (price: number) => (price < 50 ? "4.0-4.9m" : price < 75 ? "5.0-7.4m" : price < 100 ? "7.5-9.9m" : "10.0m+");

  const output = {
    generated_at: new Date().toISOString(),
    target_gameweeks: `${FIRST_TARGET}-${LAST_TARGET}`,
    player_gameweek_rows: rows.length,
    models: names,
    overall: metricsFor(rows),
    top_and_captain: topAndCaptain(rows),
    by_position: byKey((row) => positionNames[row.position] || String(row.position)),
    by_price: byKey((row) => priceBracket(row.price)),
    by_reliability: byKey((row) => row.reliability),
  };
  fs.writeFileSync("docs/model-performance.json", JSON.stringify(output, null, 2));
  console.log(JSON.stringify({ overall: output.overall, top_and_captain: output.top_and_captain, rows: rows.length }, null, 2));
}

main();
