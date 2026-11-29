/**
 * Backtest of the actual picks, over every finished gameweek.
 *
 * For each finished gameweek from GW4 on, the model ranks players using ONLY
 * data from before that gameweek, then we check what the players it picked
 * actually scored. Two kinds of picks are compared:
 *
 *  - ordinary picks: the ten highest projected players;
 *  - differentials: the highest projected players that are NOT the obvious
 *    template, so a shortlist of low-owned names.
 *
 * Ownership honesty: FPL only publishes the CURRENT owned percentage, not the
 * percentage as it was in a past gameweek. Using it directly would leak the
 * future, because a player's ownership today reflects how he has scored since.
 * So differentials are defined two ways:
 *   1. "prior-info differential": outside the top 30 by points accumulated
 *      before that gameweek. Only pre-gameweek data, no leak. This is the
 *      headline number.
 *   2. "ownership proxy differential": current ownership under 10%. Reported
 *      for completeness and labelled as carrying look-ahead bias.
 *
 * Run: npx tsx scripts/backtest_picks.ts [lastGameweek]
 */

import { meanAbsoluteError, spearmanCorrelation } from "../services/backtest_metrics";

const BASE = "https://fantasy.premierleague.com/api";
const PICKS_PER_GAMEWEEK = 10;
const HIT_THRESHOLD = 5;

interface GwStats {
  points: number;
  minutes: number;
}

type LiveByGw = Map<number, Map<number, GwStats>>;

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "FPL-Expert-backtest/1.0" },
  });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.json();
}

async function loadGameweeks(last: number): Promise<LiveByGw> {
  const out: LiveByGw = new Map();
  for (let gw = 1; gw <= last; gw += 1) {
    const payload = await getJson(`${BASE}/event/${gw}/live/`);
    const map = new Map<number, GwStats>();
    for (const element of payload.elements || []) {
      const stats = element.stats || {};
      map.set(Number(element.id), {
        points: Number(stats.total_points) || 0,
        minutes: Number(stats.minutes) || 0,
      });
    }
    out.set(gw, map);
  }
  return out;
}

interface Candidate {
  id: number;
  predicted: number;
  naive: number;
  actual: number;
  ownership: number;
  pointsBefore: number;
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

interface PickOutcome {
  gw: number;
  picks: number[];
  average: number;
  hits: number;
  blanks: number;
}

function summarisePicks(gw: number, rows: Candidate[]): PickOutcome {
  const points = rows.map((row) => row.actual);
  return {
    gw,
    picks: rows.map((row) => row.id),
    average: round(average(points)),
    hits: rows.filter((row) => row.actual >= HIT_THRESHOLD).length,
    blanks: rows.filter((row) => row.actual <= 2).length,
  };
}

async function main() {
  const lastGw = Number(process.argv[2]) || 12;
  const bootstrap = await getJson(`${BASE}/bootstrap-static/`);
  const fixturesRaw = await getJson(`${BASE}/fixtures/`);

  const finished = new Set<number>(
    (bootstrap.events || [])
      .filter((event: any) => event.finished === true)
      .map((event: any) => Number(event.id))
  );

  const teamOf = new Map<number, number>();
  const ownership = new Map<number, number>();
  for (const element of bootstrap.elements || []) {
    teamOf.set(Number(element.id), Number(element.team));
    ownership.set(Number(element.id), Number(element.selected_by_percent) || 0);
  }

  const difficultyByTeamGw = new Map<string, number>();
  for (const fixture of fixturesRaw) {
    const gw = Number(fixture.event);
    if (!Number.isFinite(gw)) continue;
    difficultyByTeamGw.set(`${fixture.team_h}-${gw}`, Number(fixture.team_h_difficulty) || 3);
    difficultyByTeamGw.set(`${fixture.team_a}-${gw}`, Number(fixture.team_a_difficulty) || 3);
  }

  const gameweeks = await loadGameweeks(lastGw);
  const evaluated = [...finished].filter((gw) => gw >= 4 && gw <= lastGw).sort((a, b) => a - b);

  const perGameweek: Array<Record<string, any>> = [];
  const allCandidates: Candidate[] = [];
  const allModel: Candidate[] = [];
  const allNaive: Candidate[] = [];
  const allPriorDiffs: Candidate[] = [];
  const allOwnershipDiffs: Candidate[] = [];

  for (const gw of evaluated) {
    const current = gameweeks.get(gw);
    if (!current) continue;

    const candidates: Candidate[] = [];
    for (const [id, stats] of current) {
      let totalPoints = 0;
      let games = 0;
      let recentPoints = 0;
      let recentGames = 0;
      let available = 0;
      for (let previous = gw - 1; previous >= Math.max(1, gw - 6); previous -= 1) {
        const past = gameweeks.get(previous)?.get(id);
        if (!past) continue;
        available += 1;
        if (past.minutes > 0) {
          totalPoints += past.points;
          games += 1;
          if (recentGames < 3) {
            recentPoints += past.points;
            recentGames += 1;
          }
        }
      }
      if (games < 3 || available === 0) continue;

      const ppg = totalPoints / games;
      const form = recentGames > 0 ? recentPoints / recentGames : ppg;
      const team = teamOf.get(id);
      const difficulty = team !== undefined ? difficultyByTeamGw.get(`${team}-${gw}`) : undefined;
      const fixtureFactor =
        difficulty === undefined ? 1 : Math.max(0.85, Math.min(1.15, 1 + (3 - difficulty) * 0.08));
      const appearance = games / available;
      const predicted = (ppg * 0.7 + form * 0.3) * appearance * fixtureFactor;

      candidates.push({
        id,
        predicted,
        naive: ppg,
        actual: stats.points,
        ownership: ownership.get(id) || 0,
        pointsBefore: totalPoints,
      });
    }

    const byPointsBefore = [...candidates].sort((a, b) => b.pointsBefore - a.pointsBefore);
    const priorTemplate = new Set(byPointsBefore.slice(0, 30).map((row) => row.id));

    const modelPicks = [...candidates].sort((a, b) => b.predicted - a.predicted).slice(0, PICKS_PER_GAMEWEEK);
    const naivePicks = [...candidates].sort((a, b) => b.naive - a.naive).slice(0, PICKS_PER_GAMEWEEK);
    const priorDiffs = candidates
      .filter((row) => !priorTemplate.has(row.id))
      .sort((a, b) => b.predicted - a.predicted)
      .slice(0, PICKS_PER_GAMEWEEK);
    const ownershipDiffs = candidates
      .filter((row) => row.ownership < 10)
      .sort((a, b) => b.predicted - a.predicted)
      .slice(0, PICKS_PER_GAMEWEEK);

    allCandidates.push(...candidates);
    allModel.push(...modelPicks);
    allNaive.push(...naivePicks);
    allPriorDiffs.push(...priorDiffs);
    allOwnershipDiffs.push(...ownershipDiffs);

    const captain = modelPicks[0];
    perGameweek.push({
      gw,
      players_considered: candidates.length,
      captain: captain ? { id: captain.id, actual: captain.actual } : null,
      average_player: round(average(candidates.map((row) => row.actual))),
      model: summarisePicks(gw, modelPicks),
      naive: summarisePicks(gw, naivePicks),
      prior_info_differentials: summarisePicks(gw, priorDiffs),
      ownership_proxy_differentials: summarisePicks(gw, ownershipDiffs),
    });
  }

  const overall = (rows: Candidate[]) => ({
    picks: rows.length,
    average_points: round(average(rows.map((row) => row.actual))),
    hit_rate: round(rows.filter((row) => row.actual >= HIT_THRESHOLD).length / Math.max(1, rows.length)),
    blank_rate: round(rows.filter((row) => row.actual <= 2).length / Math.max(1, rows.length)),
  });

  const modelMae = meanAbsoluteError(allModel.map((row) => ({ predicted: row.predicted, actual: row.actual })));
  const naiveMae = meanAbsoluteError(allNaive.map((row) => ({ predicted: row.naive, actual: row.actual })));

  const report = {
    gameweeks_evaluated: evaluated,
    picks_per_gameweek: PICKS_PER_GAMEWEEK,
    hit_threshold_points: HIT_THRESHOLD,
    overall: {
      model_picks: overall(allModel),
      naive_ppg_picks: overall(allNaive),
      prior_info_differentials: overall(allPriorDiffs),
      ownership_proxy_differentials: overall(allOwnershipDiffs),
    },
    average_points_of_every_eligible_player: round(
      average(perGameweek.map((row) => row.average_player))
    ),
    prediction_error_on_picks: { model: modelMae, naive_ppg: naiveMae },
    rank_correlation_all_players: spearmanCorrelation(
      allCandidates.map((row) => row.predicted),
      allCandidates.map((row) => row.actual)
    ),
    rank_correlation_within_model_picks: spearmanCorrelation(
      allModel.map((row) => row.predicted),
      allModel.map((row) => row.actual)
    ),
    per_gameweek: perGameweek,
    notes: [
      "Walk-forward: every prediction uses only gameweeks before the one being scored.",
      "prior_info_differentials exclude the top 30 players by points accumulated before that gameweek, so no future information is used.",
      "ownership_proxy_differentials use today's owned percentage (<10%) and therefore carry look-ahead bias; they are shown for completeness, not as the headline.",
    ],
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
