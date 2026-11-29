/**
 * Captaincy tuning and validation.
 *
 * Two measurements:
 *
 *  1. Captaincy alone. For every gameweek, the candidate pool is the eleven
 *     players the user actually started, so the only thing that changes is who
 *     gets the armband. Methods compared: the plain projection the app used
 *     before (points per game, form, fixture), the same without any ceiling
 *     tilt, the ceiling model across a grid of weights, and "captain the
 *     highest scorer so far".
 *  2. The full manager simulation, with the ceiling model choosing the XI,
 *     transfers and captain, scored against his real 440 points from GW4-11.
 *
 * Weights are tuned on gameweeks 4 to 7 only. Gameweeks 8 to 11 are held out and
 * reported separately, for the tuned weight and for every other weight, so an
 * overfit would show up as a train gain that does not survive.
 *
 * Run: npx tsx scripts/captaincy_tuning.ts [cachePath]
 */

import {
  aggregateFromHistory,
  chooseCaptain,
  projectCaptainCandidate,
  CaptainAggregate,
  CaptainWeights,
  DEFAULT_CAPTAIN_WEIGHTS,
  FixtureContext,
} from "../services/captaincy_model";

const BASE = "https://fantasy.premierleague.com/api";
const ENTRY = 4107702;
const TRAIN = [4, 5, 6, 7];
const HOLDOUT = [8, 9, 10, 11];

interface GwStats {
  points: number;
  minutes: number;
}

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "FPL-Expert-captaincy/1.0" },
  });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.json();
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

interface Dataset {
  players: Map<number, { name: string; position: number; team: number; cost: number }>;
  historyRows: Map<number, Array<Record<string, any>>>;
  fixturesByTeamGw: Map<string, FixtureContext[]>;
  live: Map<number, Map<number, GwStats>>;
  picks: Map<number, any>;
}

async function loadDataset(cachePath: string): Promise<Dataset> {
  const fs = await import("node:fs");
  const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const bootstrap = cached.bootstrap;
  const players = new Map<number, { name: string; position: number; team: number; cost: number }>();
  for (const element of bootstrap.elements || []) {
    players.set(Number(element.id), {
      name: String(element.web_name),
      position: Number(element.element_type),
      team: Number(element.team),
      cost: Number(element.now_cost),
    });
  }
  const historyRows = new Map<number, Array<Record<string, any>>>();
  for (const [id, payload] of Object.entries(cached.history || {})) {
    const rows = (payload as any)?.history || [];
    historyRows.set(Number(id), rows);
  }

  const fixturesRaw = await getJson(`${BASE}/fixtures/`);
  const fixturesByTeamGw = new Map<string, FixtureContext[]>();
  const push = (team: number, gw: number, context: FixtureContext) => {
    const key = `${team}-${gw}`;
    const list = fixturesByTeamGw.get(key) || [];
    list.push(context);
    fixturesByTeamGw.set(key, list);
  };
  for (const fixture of fixturesRaw) {
    const gw = Number(fixture.event);
    if (!Number.isFinite(gw)) continue;
    push(Number(fixture.team_h), gw, { difficulty: Number(fixture.team_h_difficulty) || 3, is_home: true });
    push(Number(fixture.team_a), gw, { difficulty: Number(fixture.team_a_difficulty) || 3, is_home: false });
  }

  const live = new Map<number, Map<number, GwStats>>();
  const picks = new Map<number, any>();
  for (const gw of [...TRAIN, ...HOLDOUT]) {
    const payload = await getJson(`${BASE}/event/${gw}/live/`);
    const map = new Map<number, GwStats>();
    for (const element of payload.elements || []) {
      map.set(Number(element.id), {
        points: Number(element.stats?.total_points) || 0,
        minutes: Number(element.stats?.minutes) || 0,
      });
    }
    live.set(gw, map);
    picks.set(gw, await getJson(`${BASE}/entry/${ENTRY}/event/${gw}/picks/`));
  }

  return { players, historyRows, fixturesByTeamGw, live, picks };
}

function rowRound(row: Record<string, any>): number | null {
  if (typeof row.round === "number") return row.round;
  if (typeof row.event === "number") return row.event;
  return null;
}

function aggregateFor(dataset: Dataset, id: number, gw: number): CaptainAggregate {
  const position = dataset.players.get(id)?.position || 3;
  const rows = (dataset.historyRows.get(id) || []).filter((row) => {
    const round = rowRound(row);
    return round !== null && round < gw;
  });
  const aggregate = aggregateFromHistory(position, rows, Math.max(1, gw - 1));
  const recentRows = rows.slice(-3);
  let recentMinutes = 0;
  let recentXg = 0;
  let recentXa = 0;
  for (const row of recentRows) {
    recentMinutes += Number(row.minutes) || 0;
    recentXg += parseFloat(String(row.expected_goals ?? "0")) || 0;
    recentXa += parseFloat(String(row.expected_assists ?? "0")) || 0;
  }
  if (recentMinutes > 0) {
    aggregate.recent_xg90 = (recentXg / recentMinutes) * 90;
    aggregate.recent_xa90 = (recentXa / recentMinutes) * 90;
  }
  return aggregate;
}

function fixturesFor(dataset: Dataset, id: number, gw: number): FixtureContext[] {
  const team = dataset.players.get(id)?.team;
  if (team === undefined) return [];
  return dataset.fixturesByTeamGw.get(`${team}-${gw}`) || [];
}

/** The projection the app used before this change: points per game, form, fixture. */
function legacyProjection(dataset: Dataset, id: number, gw: number): number {
  const rows = (dataset.historyRows.get(id) || []).filter((row) => {
    const round = rowRound(row);
    return round !== null && round < gw;
  });
  let total = 0;
  let games = 0;
  let recent = 0;
  let recentGames = 0;
  let available = 0;
  for (const row of rows) {
    available += 1;
    const minutes = Number(row.minutes) || 0;
    if (minutes > 0) {
      total += Number(row.total_points) || 0;
      games += 1;
      if (recentGames < 3) {
        recent += Number(row.total_points) || 0;
        recentGames += 1;
      }
    }
  }
  if (games === 0) return 0;
  const ppg = total / games;
  const form = recentGames > 0 ? recent / recentGames : ppg;
  const fixtures = fixturesFor(dataset, id, gw);
  const difficulty = fixtures.length > 0 ? fixtures.reduce((sum, f) => sum + f.difficulty, 0) / fixtures.length : 3;
  const factor = Math.max(0.85, Math.min(1.15, 1 + (3 - difficulty) * 0.08));
  const appearance = games / Math.max(available, 1);
  return (ppg * 0.7 + form * 0.3) * appearance * factor;
}

function pointsBefore(dataset: Dataset, id: number, gw: number): number {
  return (dataset.historyRows.get(id) || []).reduce((sum, row) => {
    const round = rowRound(row);
    if (round === null || round >= gw) return sum;
    return sum + (Number(row.total_points) || 0);
  }, 0);
}

interface MethodResult {
  method: string;
  train: number;
  holdout: number;
  perGw: Record<number, { captain: string; points: number }>;
}

function evaluateMethod(
  dataset: Dataset,
  method: string,
  pickCaptain: (candidates: number[], gw: number) => number | null
): MethodResult {
  const perGw: Record<number, { captain: string; points: number }> = {};
  let train = 0;
  let holdout = 0;
  for (const gw of [...TRAIN, ...HOLDOUT]) {
    const picksPayload = dataset.picks.get(gw);
    const xi: number[] = (picksPayload?.picks || [])
      .filter((pick: any) => Number(pick.multiplier) > 0)
      .map((pick: any) => Number(pick.element));
    const chosen = pickCaptain(xi, gw);
    const points = chosen === null ? 0 : dataset.live.get(gw)?.get(chosen)?.points || 0;
    perGw[gw] = { captain: chosen === null ? "-" : dataset.players.get(chosen)?.name || String(chosen), points };
    if (TRAIN.includes(gw)) train += points;
    else holdout += points;
  }
  return { method, train, holdout, perGw };
}

const WEIGHT_GRID: CaptainWeights[] = [];
for (const ceiling of [0, 0.25, 0.5, 1, 2]) {
  for (const recentWeight of [0, 0.35, 0.6]) {
    WEIGHT_GRID.push({ ...DEFAULT_CAPTAIN_WEIGHTS, ceiling, min_start_rate: 0.4, recent_weight: recentWeight });
  }
}

function weightLabel(weights: CaptainWeights): string {
  return `ceiling=${weights.ceiling}, recent=${weights.recent_weight}`;
}

function pickWithWeights(dataset: Dataset, weights: CaptainWeights) {
  return (candidates: number[], gw: number): number | null => {
    const choice = chooseCaptain(
      candidates.map((id) => ({
        id,
        meta: null,
        aggregate: aggregateFor(dataset, id, gw),
        fixtures: fixturesFor(dataset, id, gw),
      })),
      weights
    );
    return choice.captain?.id ?? null;
  };
}

interface SimResult {
  label: string;
  perGw: Array<{ gw: number; points: number; captain: string; captainPoints: number }>;
  trainPoints: number;
  holdoutPoints: number;
  cumulative: number;
  transfers: number;
}

/** Full manager simulation with the ceiling model choosing XI, transfers and captain. */
function simulate(
  dataset: Dataset,
  label: string,
  transfersPerGw: number,
  weights: CaptainWeights
): SimResult {
  const startSquad: number[] = (dataset.picks.get(4)?.picks || []).map((pick: any) => Number(pick.element));
  let squad = [...startSquad];
  const startCost = squad.reduce((sum, id) => sum + (dataset.players.get(id)?.cost || 0), 0);
  let bank = Math.max(0, 1000 - startCost);
  const perGw: Array<{ gw: number; points: number; captain: string; captainPoints: number }> = [];
  let cumulative = 0;
  let trainPoints = 0;
  let holdoutPoints = 0;
  let transferCount = 0;

  for (const gw of [...TRAIN, ...HOLDOUT]) {
    const expected = new Map<number, number>();
    for (const [id] of dataset.players) {
      const aggregate = aggregateFor(dataset, id, gw);
      const fixtures = fixturesFor(dataset, id, gw);
      expected.set(id, projectCaptainCandidate(aggregate, fixtures, weights).expected_points);
    }

    for (let move = 0; move < transfersPerGw; move += 1) {
      const clubCount = new Map<number, number>();
      for (const id of squad) {
        const team = dataset.players.get(id)?.team || 0;
        clubCount.set(team, (clubCount.get(team) || 0) + 1);
      }
      let best: { sell: number; buy: number; gain: number } | null = null;
      for (const sell of squad) {
        const sellPlayer = dataset.players.get(sell);
        if (!sellPlayer) continue;
        for (const [buy, buyPlayer] of dataset.players) {
          if (squad.includes(buy)) continue;
          if (buyPlayer.position !== sellPlayer.position) continue;
          if (buyPlayer.cost > sellPlayer.cost + bank) continue;
          const clubs = clubCount.get(buyPlayer.team) || 0;
          if (buyPlayer.team !== sellPlayer.team && clubs >= 3) continue;
          const gain = (expected.get(buy) || 0) - (expected.get(sell) || 0);
          if (!best || gain > best.gain) best = { sell, buy, gain };
        }
      }
      if (!best || best.gain <= 0.1) break;
      const sellPlayer = dataset.players.get(best.sell)!;
      const buyPlayer = dataset.players.get(best.buy)!;
      bank += sellPlayer.cost - buyPlayer.cost;
      squad = squad.map((id) => (id === best!.sell ? best!.buy : id));
      transferCount += 1;
    }

    // legal XI by expected points
    const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
    for (const id of squad) {
      const position = dataset.players.get(id)?.position || 3;
      byPosition[position].push(id);
    }
    for (const position of [1, 2, 3, 4]) {
      byPosition[position].sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));
    }
    let bestXi: number[] = [];
    let bestScore = -Infinity;
    for (let def = 3; def <= 5; def += 1) {
      for (let mid = 2; mid <= 5; mid += 1) {
        for (let fwd = 1; fwd <= 3; fwd += 1) {
          if (1 + def + mid + fwd !== 11) continue;
          if (byPosition[2].length < def || byPosition[3].length < mid || byPosition[4].length < fwd) continue;
          const xi = [byPosition[1][0], ...byPosition[2].slice(0, def), ...byPosition[3].slice(0, mid), ...byPosition[4].slice(0, fwd)];
          const score = xi.reduce((sum, id) => sum + (expected.get(id) || 0), 0);
          if (score > bestScore) {
            bestScore = score;
            bestXi = xi;
          }
        }
      }
    }

    const minutes = dataset.live.get(gw) || new Map<number, GwStats>();
    const played = (id: number) => (minutes.get(id)?.minutes || 0) > 0;
    const bench = squad
      .filter((id) => !bestXi.includes(id))
      .sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));
    let xi = [...bestXi];
    for (const substitute of bench) {
      if ((dataset.players.get(substitute)?.position || 3) === 1) continue;
      const blank = xi.find((id) => !played(id));
      if (!blank) break;
      const candidate = xi.map((id) => (id === blank ? substitute : id));
      const counts = { 1: 0, 2: 0, 3: 0, 4: 0 } as Record<number, number>;
      for (const id of candidate) counts[dataset.players.get(id)?.position || 3] += 1;
      if (counts[1] === 1 && counts[2] >= 3 && counts[2] <= 5 && counts[3] >= 2 && counts[3] <= 5 && counts[4] >= 1 && counts[4] <= 3) {
        xi = candidate;
      }
    }

    const captainChoice = chooseCaptain(
      xi.map((id) => ({
        id,
        meta: null,
        aggregate: aggregateFor(dataset, id, gw),
        fixtures: fixturesFor(dataset, id, gw),
      })),
      weights
    );
    const captain = captainChoice.captain?.id ?? xi[0];
    let points = 0;
    for (const id of xi) points += minutes.get(id)?.points || 0;
    const captainPoints = minutes.get(captain)?.points || 0;
    points += captainPoints;
    cumulative += points;
    if (TRAIN.includes(gw)) trainPoints += points;
    else holdoutPoints += points;
    perGw.push({ gw, points, captain: dataset.players.get(captain)?.name || String(captain), captainPoints });
  }

  return { label, perGw, trainPoints, holdoutPoints, cumulative, transfers: transferCount };
}

async function main() {
  const cachePath = process.argv[2] || "/tmp/fpl_hist.json";
  const dataset = await loadDataset(cachePath);

  const results: MethodResult[] = [];
  results.push(
    evaluateMethod(dataset, "legacy projection (app before this change)", (candidates, gw) => {
      let best: number | null = null;
      let bestValue = -Infinity;
      for (const id of candidates) {
        const value = legacyProjection(dataset, id, gw);
        if (value > bestValue) {
          bestValue = value;
          best = id;
        }
      }
      return best;
    })
  );
  results.push(
    evaluateMethod(dataset, "highest points so far", (candidates, gw) => {
      let best: number | null = null;
      let bestValue = -Infinity;
      for (const id of candidates) {
        const value = pointsBefore(dataset, id, gw);
        if (value > bestValue) {
          bestValue = value;
          best = id;
        }
      }
      return best;
    })
  );
  for (const weights of WEIGHT_GRID) {
    results.push(evaluateMethod(dataset, `ceiling model (${weightLabel(weights)})`, pickWithWeights(dataset, weights)));
  }
  // Extra rules tried after the grid: the armband only on attackers, and a
  // shortlist of the top three by expected points with the biggest upside.
  const attackersOnly = (weights: CaptainWeights) => (candidates: number[], gw: number): number | null => {
    const attackers = candidates.filter((id) => (dataset.players.get(id)?.position || 3) >= 3);
    const pool = attackers.length >= 2 ? attackers : candidates;
    return pickWithWeights(dataset, weights)(pool, gw);
  };
  results.push(evaluateMethod(dataset, "expected points, attackers only", attackersOnly({ ...DEFAULT_CAPTAIN_WEIGHTS, ceiling: 0 })));
  results.push(evaluateMethod(dataset, "expected points + ceiling 1, attackers only", attackersOnly({ ...DEFAULT_CAPTAIN_WEIGHTS, ceiling: 1 })));
  results.push(
    evaluateMethod(dataset, "top-3 by expected points, then biggest upside", (candidates, gw) => {
      const scored = candidates.map((id) => ({
        id,
        projection: projectCaptainCandidate(aggregateFor(dataset, id, gw), fixturesFor(dataset, id, gw), { ...DEFAULT_CAPTAIN_WEIGHTS, ceiling: 0 }),
      }));
      scored.sort((a, b) => b.projection.expected_points - a.projection.expected_points);
      const shortlist = scored.slice(0, 3);
      const upside = new Map(
        shortlist.map((row) => [
          row.id,
          projectCaptainCandidate(aggregateFor(dataset, row.id, gw), fixturesFor(dataset, row.id, gw), { ...DEFAULT_CAPTAIN_WEIGHTS, ceiling: 0 }).ceiling,
        ])
      );
      let best: number | null = null;
      let bestValue = -Infinity;
      for (const row of shortlist) {
        const value = upside.get(row.id) || 0;
        if (value > bestValue) {
          bestValue = value;
          best = row.id;
        }
      }
      return best;
    })
  );
  results.push(
    evaluateMethod(dataset, "expected points, attackers only, top-3 upside", (candidates, gw) => {
      const attackers = candidates.filter((id) => (dataset.players.get(id)?.position || 3) >= 3);
      const pool = attackers.length >= 2 ? attackers : candidates;
      const scored = pool.map((id) => ({
        id,
        projection: projectCaptainCandidate(aggregateFor(dataset, id, gw), fixturesFor(dataset, id, gw), { ...DEFAULT_CAPTAIN_WEIGHTS, ceiling: 0 }),
      }));
      scored.sort((a, b) => b.projection.expected_points - a.projection.expected_points);
      const shortlist = scored.slice(0, 3);
      let best: number | null = null;
      let bestValue = -Infinity;
      for (const row of shortlist) {
        if (row.projection.ceiling > bestValue) {
          bestValue = row.projection.ceiling;
          best = row.id;
        }
      }
      return best;
    })
  );

  results.push(evaluateMethod(dataset, "FINAL DEFAULT: expected points with position preference", pickWithWeights(dataset, DEFAULT_CAPTAIN_WEIGHTS)));
  const sortedByTrain = [...results].sort((a, b) => b.train - a.train);
  const best = sortedByTrain[0];

  const simulations = [
    simulate(dataset, "model, 1 transfer per GW, tuned weights", 1, DEFAULT_CAPTAIN_WEIGHTS),
    simulate(dataset, "model, 2 transfers per GW, tuned weights", 2, DEFAULT_CAPTAIN_WEIGHTS),
    simulate(dataset, "model, no transfers, tuned weights", 0, DEFAULT_CAPTAIN_WEIGHTS),
  ];

  const output = {
    train: TRAIN,
    holdout: HOLDOUT,
    tunedWeights: DEFAULT_CAPTAIN_WEIGHTS,
    captaincy: {
      bestOnTrain: best.method,
      bestTrainPoints: best.train,
      bestHoldoutPoints: best.holdout,
      methods: results.map((result) => ({
        method: result.method,
        train: result.train,
        holdout: result.holdout,
        perGw: result.perGw,
      })),
    },
    simulations,
    reference: { realPointsGw4To11: 440, realSeasonTotal: 638 },
  };
  console.log(JSON.stringify(output, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
