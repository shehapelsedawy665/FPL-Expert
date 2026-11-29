/**
 * Does the fitted feature model work on today's live data, and what does it
 * change?
 *
 * Fetches the live FPL bootstrap, fixtures and the per-player match histories,
 * then builds the squad projection twice: once with the app's own expected
 * points model and once with the fitted feature model, on exactly the same
 * inputs. Prints both top fifteens and the reason behind each feature-model
 * pick, so the live wiring can be checked by eye instead of trusted.
 *
 * Run: npx tsx scripts/feature_live_check.ts [howManyPlayers]
 */

import { fetchBootstrapData, fetchFixtures, fetchPlayerHistories, getSharedPlayerPriors } from "../services/fpl_service";
import { buildDecisionSquadFromPlayers } from "../services/decision_engine";
import { loadFeatureModelFile } from "../services/feature_model_file";
import { projectAll, buildFixturesByTeamGw, buildTeamForm, priorFromHistoryPast, describeProjection } from "../services/feature_projection";

async function main() {
  const limit = Math.max(20, Number(process.argv[2]) || 90);
  const bootstrap = await fetchBootstrapData();
  const fixtures = await fetchFixtures();
  const predictionGw = Number(bootstrap.snapshot?.boundary?.prediction_gameweek) || Number(bootstrap.reference_gameweek) || 0;

  // The players that matter for a squad: the most owned, plus anyone priced as a
  // premium, which is where captaincy decisions actually live.
  const ranked = [...bootstrap.players]
    .filter((player) => Number(player.minutes) > 0 || Number(player.now_cost) >= 90)
    .sort(
      (a, b) =>
        Number(b.selected_by_percent || 0) - Number(a.selected_by_percent || 0) ||
        Number(b.now_cost || 0) - Number(a.now_cost || 0)
    );
  const chosen = ranked.slice(0, limit);
  const ids = chosen.map((player) => Number(player.id)).filter((id) => Number.isFinite(id) && id > 0);
  const histories = await fetchPlayerHistories(ids);
  const priors = getSharedPlayerPriors();

  const modelFile = loadFeatureModelFile();
  if (!modelFile) {
    console.error("no model file at models/feature_model.json");
    process.exit(1);
  }

  const playersById = new Map<number, { name: string; position: number; team: number; price: number }>();
  for (const player of chosen) {
    playersById.set(Number(player.id), {
      name: String(player.web_name),
      position: Number(player.element_type) || 3,
      team: Number(player.team) || 0,
      price: Number(player.now_cost) || 45,
    });
  }

  const projection = projectAll({
    players: playersById,
    historyFor: (id) => histories[id] || null,
    priorFor: (id) => priorFromHistoryPast(priors[id] || null),
    gw: predictionGw,
    fixturesByTeamGw: buildFixturesByTeamGw(fixtures),
    teamForm: buildTeamForm(fixtures),
    modelFile,
  });

  const appSquad = buildDecisionSquadFromPlayers({
    players: chosen,
    snapshot: bootstrap.snapshot,
    allFixtures: fixtures,
    allTeams: bootstrap.teams,
    playerHistories: histories,
    playerPriors: priors,
  });
  const featureSquad = buildDecisionSquadFromPlayers({
    players: chosen,
    snapshot: bootstrap.snapshot,
    allFixtures: fixtures,
    allTeams: bootstrap.teams,
    playerHistories: histories,
    playerPriors: priors,
    featureModel: modelFile,
  });

  const positionName: Record<number, string> = { 1: "GK", 2: "DEF", 3: "MID", 4: "FWD" };
  const rows = (squad: typeof appSquad) =>
    [...squad]
      .sort((a, b) => b.decision_expected_points - a.decision_expected_points)
      .slice(0, 15)
      .map((player) => ({
        name: player.web_name,
        pos: positionName[player.element_type] || "MID",
        xpts: Number(player.decision_expected_points.toFixed(2)),
        source: player.projection_source,
        reason: player.projection_reason,
      }));

  console.log(JSON.stringify({
    prediction_gameweek: predictionGw,
    players_checked: chosen.length,
    projected_by_feature_model: projection.points.size,
    feature_model_top15: rows(featureSquad),
    app_model_top15: rows(appSquad),
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
