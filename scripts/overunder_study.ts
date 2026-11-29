/**
 * Who is over- and under-performing, with the luck taken out.
 *
 * Two separate questions. First, points against what the model expected before
 * each gameweek. Second, goals against expected goals, which is the noisiest
 * thing in football and is shrunk hard.
 *
 * Shrinkage: a difference is multiplied by minutes / (minutes + K), so a player
 * with a full season behind him keeps most of his edge and a player with two
 * good games keeps almost none of it. The z is a rough screen, not a test.
 *
 * Run: npx tsx scripts/overunder_study.ts
 */

import fs from "node:fs";
import {
  buildFixturesByTeamGw,
  buildTeamForm,
  computeFeatureVector,
  predictPoints,
  type FeatureModelFile,
} from "../services/feature_projection";
import { bandPrior, seasonPrior } from "../services/xp_engine";

const CACHE_PATH = "/tmp/live_season_cache.json";
const MODEL_PATH = "models/feature_model.json";
const MINUTES_K = 450;
const LAST_GW = 11;

function main(): void {
  const cache = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  const modelFile = JSON.parse(fs.readFileSync(MODEL_PATH, "utf8")) as FeatureModelFile;
  const models = new Map<number, any>();
  for (const [position, model] of Object.entries(modelFile.models)) models.set(Number(position), model);
  const teams = new Map<number, string>();
  for (const team of cache.bootstrap.teams || []) teams.set(Number(team.id), String(team.short_name));

  const rows: any[] = [];
  for (const element of cache.bootstrap.elements || []) {
    const id = Number(element.id);
    const position = Number(element.element_type);
    const price = Number(element.now_cost) || 45;
    const history = (cache.histories[String(id)] || []).filter(
      (row: any) => Number(row.round) > 0 && Number(row.round) <= LAST_GW
    );
    if (history.length < 3) continue;
    const pastRows = cache.past[String(id)] || [];
    const lastSeason = pastRows[pastRows.length - 1] || null;
    const prior = lastSeason
      ? seasonPrior(position, price, {
          minutes: Number(lastSeason.minutes) || 0,
          xg: Number(lastSeason.expected_goals) || 0,
          xa: Number(lastSeason.expected_assists) || 0,
          bonus: Number(lastSeason.bonus) || 0,
          saves: Number(lastSeason.saves) || 0,
          starts: Number(lastSeason.starts) || 0,
          dc: 0,
          matches: Math.min(38, Math.round((Number(lastSeason.minutes) || 0) / 90)),
        })
      : bandPrior(position, price);

    let predicted = 0;
    let actual = 0;
    let minutes = 0;
    const residuals: number[] = [];
    for (const targetGw of history.map((row: any) => Number(row.round))) {
      const before = history.filter((row: any) => Number(row.round) < targetGw);
      if (before.length < 3) continue;
      const pastFixtures = (cache.fixtures || []).filter((fixture: any) => Number(fixture.event) < targetGw);
      const vector = computeFeatureVector({
        history: before,
        player: { name: String(element.web_name), position, team: Number(element.team), price },
        gw: targetGw,
        fixturesByTeamGw: buildFixturesByTeamGw(cache.fixtures || []),
        teamForm: buildTeamForm(pastFixtures),
        prior,
      });
      if (!vector) continue;
      const row = history.find((item: any) => Number(item.round) === targetGw);
      const scored = Number(row.total_points) || 0;
      const expected = predictPoints(models.get(position), vector);
      predicted += expected;
      actual += scored;
      minutes += Number(row.minutes) || 0;
      residuals.push(scored - expected);
    }
    if (residuals.length < 3) continue;

    const difference = actual - predicted;
    const shrink = minutes / (minutes + MINUTES_K);
    const sd = Math.sqrt(residuals.reduce((sum, value) => sum + value * value, 0) / residuals.length);
    const standardError = sd / Math.sqrt(residuals.length);
    const z = standardError > 0 ? (difference * shrink) / standardError : 0;

    const goals = history.reduce((sum: number, row: any) => sum + (Number(row.goals_scored) || 0), 0);
    const assists = history.reduce((sum: number, row: any) => sum + (Number(row.assists) || 0), 0);
    const xg = history.reduce((sum: number, row: any) => sum + (Number(row.expected_goals) || 0), 0);
    const xa = history.reduce((sum: number, row: any) => sum + (Number(row.expected_assists) || 0), 0);

    rows.push({
      id,
      name: String(element.web_name),
      position: ["", "GK", "DEF", "MID", "FWD"][position] || "MID",
      team: teams.get(Number(element.team)) || "",
      price: Math.round(price) / 10,
      gameweeks: residuals.length,
      minutes,
      actual: Math.round(actual * 10) / 10,
      expected: Math.round(predicted * 10) / 10,
      difference: Math.round(difference * 10) / 10,
      shrunk_difference: Math.round(difference * shrink * 10) / 10,
      z: Math.round(z * 100) / 100,
      goals,
      xg: Math.round(xg * 10) / 10,
      goals_minus_xg: Math.round((goals - xg) * 10) / 10,
      assists,
      xa: Math.round(xa * 10) / 10,
    });
  }

  const byShrunk = [...rows].sort((a, b) => b.shrunk_difference - a.shrunk_difference);
  const output = {
    generated_at: new Date().toISOString(),
    gameweeks: "1-" + LAST_GW,
    players: rows.length,
    shrinkage_minutes_k: MINUTES_K,
    overperformers: byShrunk.slice(0, 15),
    underperformers: byShrunk.slice(-15).reverse(),
    overperformers_significant: byShrunk.filter((row) => Math.abs(row.z) >= 2 && row.shrunk_difference > 0).slice(0, 15),
    underperformers_significant: byShrunk
      .filter((row) => Math.abs(row.z) >= 2 && row.shrunk_difference < 0)
      .slice(-15)
      .reverse(),
    finishing: [...rows]
      .filter((row) => row.minutes >= 450)
      .sort((a, b) => b.goals_minus_xg - a.goals_minus_xg)
      .slice(0, 10)
      .map((row) => ({ name: row.name, team: row.team, goals: row.goals, xg: row.xg, difference: row.goals_minus_xg })),
  };
  fs.writeFileSync("docs/over-under.json", JSON.stringify(output, null, 2));
  console.log(
    JSON.stringify(
      {
        players: rows.length,
        over: output.overperformers.slice(0, 5).map((row: any) => row.name + " " + row.shrunk_difference + " (z " + row.z + ")"),
        under: output.underperformers.slice(0, 5).map((row: any) => row.name + " " + row.shrunk_difference + " (z " + row.z + ")"),
        significant_over: output.overperformers_significant.length,
        significant_under: output.underperformers_significant.length,
        finishing: output.finishing.slice(0, 5),
      },
      null,
      2
    )
  );
}

main();
