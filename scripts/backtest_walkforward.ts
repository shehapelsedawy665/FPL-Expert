/**
 * Walk-forward backtest of the points projection.
 *
 * Honest setup: for every gameweek from the evaluation start, each player is
 * predicted using ONLY what was known before that gameweek (points per game,
 * recent form and the fixture difficulty he faces), then compared with what he
 * actually scored in that gameweek. No current-season aggregates leak in, so
 * the numbers are not inflated by hindsight.
 *
 * Run: npx tsx scripts/backtest_walkforward.ts [lastGameweek]
 */

import {
  meanAbsoluteError as mae,
  spearmanCorrelation as spearman,
  topNOverlap as topOverlap,
} from "../services/backtest_metrics";

const BASE = "https://fantasy.premierleague.com/api";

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
    process.stdout.write(`loaded gameweek ${gw}\r`);
  }
  process.stdout.write("\n");
  return out;
}

interface FixtureLoad {
  difficulty: number;
}

async function loadFixtureDifficulty(): Promise<Map<number, Map<number, FixtureLoad>>> {
  const fixtures = await getJson(`${BASE}/fixtures/`);
  const byGw = new Map<number, Map<number, FixtureLoad>>();
  for (const fixture of fixtures) {
    const gw = Number(fixture.event);
    if (!Number.isFinite(gw)) continue;
    const map = byGw.get(gw) || new Map<number, FixtureLoad>();
    map.set(Number(fixture.team_h), { difficulty: Number(fixture.team_h_difficulty) || 3 });
    map.set(Number(fixture.team_a), { difficulty: Number(fixture.team_a_difficulty) || 3 });
    byGw.set(gw, map);
  }
  return byGw;
}

function fixtureFactor(difficulty: number | undefined, weight: number): number {
  if (difficulty === undefined) return 1;
  const ease = 3 - difficulty;
  return Math.max(0.85, Math.min(1.15, 1 + ease * weight));
}

interface Params {
  formWeight: number;
  fixtureWeight: number;
  minGames: number;
  /** Multiply by the chance the player appears at all. */
  appearanceWeighted?: boolean;
}

interface Row {
  id: number;
  predicted: number;
  actual: number;
}

function evaluate(
  gameweeks: LiveByGw,
  fixtures: Map<number, Map<number, FixtureLoad>>,
  playerTeam: Map<number, number>,
  fromGw: number,
  toGw: number,
  params: Params
): { rows: Row[]; perGw: Array<{ gw: number; mae: number; rho: number }> } {
  const rows: Row[] = [];
  const perGw: Array<{ gw: number; mae: number; rho: number }> = [];

  for (let gw = fromGw; gw <= toGw; gw += 1) {
    const gwRows: Row[] = [];
    const current = gameweeks.get(gw);
    if (!current) continue;

    for (const [elementId, stats] of current) {
      const team = playerTeam.get(elementId);
      let totalPoints = 0;
      let games = 0;
      let recentPoints = 0;
      let recentGames = 0;
      let available = 0;
      for (let previous = gw - 1; previous >= Math.max(1, gw - 6); previous -= 1) {
        const past = gameweeks.get(previous)?.get(elementId);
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
      if (games < params.minGames) continue;

      const ppg = totalPoints / games;
      const form = recentGames > 0 ? recentPoints / recentGames : ppg;
      const difficulty = team !== undefined ? fixtures.get(gw)?.get(team)?.difficulty : undefined;
      const baseline = ppg * (1 - params.formWeight) + form * params.formWeight;
      const appearance = params.appearanceWeighted && available > 0 ? games / available : 1;
      const predicted = baseline * appearance * fixtureFactor(difficulty, params.fixtureWeight);

      gwRows.push({ id: elementId, predicted, actual: stats.points });
    }

    rows.push(...gwRows);
    perGw.push({
      gw,
      mae: mae(gwRows),
      rho: spearman(
        gwRows.map((row) => row.predicted),
        gwRows.map((row) => row.actual)
      ),
    });
  }

  return { rows, perGw };
}

async function main() {
  const lastGw = Number(process.argv[2]) || 12;
  const trainTo = Math.max(4, lastGw - 3);
  const testFrom = trainTo + 1;

  const bootstrap = await getJson(`${BASE}/bootstrap-static/`);
  const playerTeam = new Map<number, number>();
  for (const element of bootstrap.elements || []) {
    playerTeam.set(Number(element.id), Number(element.team));
  }

  const finished = new Set<number>(
    (bootstrap.events || [])
      .filter((event: any) => event.finished === true)
      .map((event: any) => Number(event.id))
  );

  const gameweeks = await loadGameweeks(lastGw);
  const fixtures = await loadFixtureDifficulty();

  const grid: Params[] = [];
  for (const formWeight of [0, 0.15, 0.3, 0.45]) {
    for (const fixtureWeight of [0, 0.03, 0.05, 0.08]) {
      for (const appearanceWeighted of [false, true]) {
        grid.push({ formWeight, fixtureWeight, minGames: 3, appearanceWeighted });
      }
    }
  }

  const trained = grid
    .map((params) => {
      const result = evaluate(gameweeks, fixtures, playerTeam, 4, trainTo, params);
      return { params, mae: mae(result.rows), rho: spearman(
        result.rows.map((row) => row.predicted),
        result.rows.map((row) => row.actual)
      ) };
    })
    .sort((a, b) => a.mae - b.mae);

  const best = trained[0].params;
  // Score only gameweeks FPL has finished: in a live gameweek most players
  // have not kicked off, which would count as a zero-point miss.
  const finishedTest = [...finished].filter((gw) => gw >= testFrom && gw <= lastGw);
  const testTo = finishedTest.length > 0 ? Math.max(...finishedTest) : lastGw;
  const tested = evaluate(gameweeks, fixtures, playerTeam, testFrom, testTo, best);
  const naive = evaluate(gameweeks, fixtures, playerTeam, testFrom, testTo, {
    formWeight: 0,
    fixtureWeight: 0,
    minGames: 3,
  });
  const shipped = evaluate(gameweeks, fixtures, playerTeam, testFrom, testTo, {
    formWeight: 0.33,
    fixtureWeight: 0.05,
    minGames: 3,
  });

  const report = {
    gameweeks: { trained_on: `4-${trainTo}`, tested_on: `${testFrom}-${testTo}` },
    players_per_gameweek: Math.round(tested.rows.length / Math.max(1, lastGw - testFrom + 1)),
    best_params_from_training: best,
    test_mae: {
      naive_ppg: mae(naive.rows),
      shipped_weights: mae(shipped.rows),
      tuned_weights: mae(tested.rows),
    },
    test_rank_correlation: {
      naive_ppg: spearman(naive.rows.map((r) => r.predicted), naive.rows.map((r) => r.actual)),
      shipped_weights: spearman(shipped.rows.map((r) => r.predicted), shipped.rows.map((r) => r.actual)),
      tuned_weights: spearman(tested.rows.map((r) => r.predicted), tested.rows.map((r) => r.actual)),
    },
    top10_hits_per_gameweek: {
      naive_ppg: Math.round((topOverlap(naive.rows, 10 * (lastGw - testFrom + 1)) / (10 * (lastGw - testFrom + 1))) * 100) / 100,
      shipped_weights: Math.round((topOverlap(shipped.rows, 10 * (lastGw - testFrom + 1)) / (10 * (lastGw - testFrom + 1))) * 100) / 100,
      tuned_weights: Math.round((topOverlap(tested.rows, 10 * (lastGw - testFrom + 1)) / (10 * (lastGw - testFrom + 1))) * 100) / 100,
    },
    per_gameweek_tuned: tested.perGw,
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
