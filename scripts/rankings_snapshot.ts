/**
 * Value, differentials and reliability labels for the coming gameweek.
 *
 * Everything here is a label on top of the projection, not a new model: value is
 * projected points per million of price, a differential is a player the crowd
 * has not picked yet, and reliability says how safe his minutes are. Written to
 * docs/rankings.json so the app can show it without recomputing.
 *
 * Run: npx tsx scripts/rankings_snapshot.ts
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

function main(): void {
  const cache = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  const modelFile = JSON.parse(fs.readFileSync(MODEL_PATH, "utf8")) as FeatureModelFile;
  const models = new Map<number, any>();
  for (const [position, model] of Object.entries(modelFile.models)) models.set(Number(position), model);

  const predictionGw = Math.max(...Object.keys(cache.live).map(Number)) + 1;
  const pastFixtures = (cache.fixtures || []).filter((fixture: any) => Number(fixture.event) < predictionGw);
  const fixturesByTeamGw = buildFixturesByTeamGw(cache.fixtures || []);
  const teamForm = buildTeamForm(pastFixtures);
  const teams = new Map<number, string>();
  for (const team of cache.bootstrap.teams || []) teams.set(Number(team.id), String(team.short_name));

  const players: any[] = [];
  for (const element of cache.bootstrap.elements || []) {
    const id = Number(element.id);
    const position = Number(element.element_type);
    const price = Number(element.now_cost) || 45;
    const history = (cache.histories[String(id)] || []).filter(
      (row: any) => Number(row.round) > 0 && Number(row.round) < predictionGw
    );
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
    const vector = computeFeatureVector({
      history,
      player: { name: String(element.web_name), position, team: Number(element.team), price },
      gw: predictionGw,
      fixturesByTeamGw,
      teamForm,
      prior,
    });
    if (!vector) continue;
    const chance =
      typeof element.chance_of_playing_next_round === "number"
        ? Math.max(0, Math.min(1, Number(element.chance_of_playing_next_round) / 100))
        : 1;
    const xpts = predictPoints(models.get(position), vector) * chance;
    const ownership = Number(element.selected_by_percent) || 0;
    players.push({
      id,
      name: String(element.web_name),
      position: ["", "GK", "DEF", "MID", "FWD"][position] || "MID",
      team: teams.get(Number(element.team)) || "",
      price: Math.round(price) / 10,
      xpts: Math.round(xpts * 100) / 100,
      ownership,
      reliability:
        vector.startShare5 >= 0.8 ? "reliable" : vector.startShare5 >= 0.4 ? "uncertain" : "insufficient",
      value_per_million: Math.round((xpts / (price / 10)) * 100) / 100,
      differential: ownership < 10 && xpts >= 4,
      status: String(element.status || "a"),
      chance: Math.round(chance * 100),
    });
  }

  const topValue = [...players].sort((a, b) => b.value_per_million - a.value_per_million).slice(0, 20);
  const topDifferentials = [...players.filter((player) => player.differential)]
    .sort((a, b) => b.xpts - a.xpts)
    .slice(0, 20);
  const topProjected = [...players].sort((a, b) => b.xpts - a.xpts).slice(0, 20);

  fs.writeFileSync(
    "docs/rankings.json",
    JSON.stringify(
      {
        generated_at: new Date().toISOString(),
        prediction_gameweek: predictionGw,
        players_considered: players.length,
        value: topValue,
        differentials: topDifferentials,
        projected: topProjected,
        reliability_counts: players.reduce((counts: Record<string, number>, player) => {
          counts[player.reliability] = (counts[player.reliability] || 0) + 1;
          return counts;
        }, {}),
      },
      null,
      2
    )
  );
  console.log(JSON.stringify({ prediction_gameweek: predictionGw, players: players.length, value: topValue.slice(0, 3), differentials: topDifferentials.slice(0, 3) }, null, 2));
}

main();
