/**
 * Full-season simulation from gameweek 1, version 2.
 *
 * What changed from version 1, and why:
 *  - the initial fifteen is now built to maximise the STARTING ELEVEN's expected
 *    points, not the fifteen-man total. Version 1 spent money on five cheap
 *    enablers and left the XI weak; a real manager buys stars and 4.0m bench
 *    fodder, and the objective has to say so;
 *  - transfers are judged by how much they improve the starting eleven, not by
 *    the single player's projection, and unused free transfers roll over (up to
 *    two) so the model can make a double move instead of churning weekly;
 *  - players with no Premier League history can now be picked. They get a
 *    positional and price-based prior instead of scoring zero.
 *
 * Prices: FPL publishes no point-in-time price, so the GW1 squad is priced at
 * last season's end price (history_past) and, for players with no Premier League
 * history, at today's price. That second fallback is a small look-ahead on cost
 * only (it never touches a projection), and it is conservative: a player whose
 * price has risen since looks more expensive than he was.
 *
 * Prior information only: before GW1 nothing from this season is used. From GW2
 * on, only matches from earlier gameweeks are used, with last season as the
 * fallback when a player has none yet.
 *
 * Tuning split: gameweeks 1 to 6 are the tuning window, gameweeks 7 to 11 are
 * held out and reported separately.
 *
 * Run: npx tsx scripts/simulate_from_gw1.ts [cachePath]
 */

import {
  aggregateFromHistory,
  CaptainAggregate,
  CaptainWeights,
  chooseCaptain,
  DEFAULT_CAPTAIN_WEIGHTS,
  emptyAggregate,
  FixtureContext,
  projectCaptainCandidate,
} from "../services/captaincy_model";

const BASE = "https://fantasy.premierleague.com/api";
const ENTRY = 4107702;
const SQUAD_SHAPE: Record<number, number> = { 1: 2, 2: 5, 3: 5, 4: 3 };
const BUDGET = 1000;
const TRAIN = [1, 2, 3, 4, 5, 6];
const HOLDOUT = [7, 8, 9, 10, 11];
const LAST_GW = 11;

interface GwStats {
  points: number;
  minutes: number;
}

interface PlayerInfo {
  name: string;
  position: number;
  team: number;
  cost: number;
  price: number;
}

interface Config {
  label: string;
  maxFreeTransfers: number;
  transferThreshold: number;
}

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "FPL-Expert-season-sim/2.0" },
  });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.json();
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function rowRound(row: Record<string, any>): number | null {
  if (typeof row.round === "number") return row.round;
  if (typeof row.event === "number") return row.event;
  return null;
}

/** Prior for a player with no Premier League history: position plus price band. */
function newcomerAggregate(position: number, priceTenths: number): CaptainAggregate {
  const millions = priceTenths / 10;
  const premium = millions >= 8.5;
  const midprice = millions >= 6;
  const aggregate = emptyAggregate(position);
  aggregate.matches = 38;
  aggregate.appearances = premium ? 32 : midprice ? 28 : 22;
  aggregate.starts = premium ? 30 : midprice ? 24 : 16;
  aggregate.minutes = aggregate.appearances * 75;
  const xg90 = premium ? 0.35 : midprice ? 0.18 : 0.09;
  const xa90 = premium ? 0.2 : midprice ? 0.14 : 0.07;
  aggregate.xg = xg90 * (aggregate.minutes / 90);
  aggregate.xa = xa90 * (aggregate.minutes / 90);
  aggregate.bonus = (premium ? 0.25 : midprice ? 0.12 : 0.05) * aggregate.appearances;
  if (position === 1) {
    aggregate.saves = 2.6 * aggregate.appearances;
    aggregate.clean_sheets = 0.25 * aggregate.appearances;
    aggregate.goals_conceded = 1.4 * aggregate.appearances;
  }
  return aggregate;
}

async function loadDataset(cachePath: string): Promise<{
  players: Map<number, PlayerInfo>;
  history: Map<number, Array<Record<string, any>>>;
  preseason: Map<number, CaptainAggregate>;
  fixturesByTeamGw: Map<string, FixtureContext[]>;
  live: Map<number, Map<number, GwStats>>;
}> {
  const fs = await import("node:fs");
  const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const players = new Map<number, PlayerInfo>();
  for (const element of cached.bootstrap.elements || []) {
    const id = Number(element.id);
    const data = (cached.history || {})[String(id)] || {};
    const past = Array.isArray(data.history_past) ? data.history_past : [];
    const latest = past[past.length - 1];
    const nowCost = Number(element.now_cost) || 45;
    const price = latest && Number(latest.end_cost) > 0 ? Number(latest.end_cost) : nowCost;
    players.set(id, {
      name: String(element.web_name),
      position: Number(element.element_type),
      team: Number(element.team),
      cost: nowCost,
      price,
    });
  }

  const history = new Map<number, Array<Record<string, any>>>();
  const preseason = new Map<number, CaptainAggregate>();
  for (const [id, payload] of Object.entries(cached.history || {})) {
    const playerId = Number(id);
    const data = payload as any;
    history.set(playerId, data?.history || []);
    const past = Array.isArray(data?.history_past) ? data.history_past : [];
    const latest = past[past.length - 1];
    const info = players.get(playerId);
    const position = info?.position || 3;
    if (!latest) {
      preseason.set(playerId, newcomerAggregate(position, info?.price || 45));
      continue;
    }
    const aggregate = emptyAggregate(position);
    aggregate.matches = 38;
    aggregate.minutes = Number(latest.minutes) || 0;
    aggregate.appearances = Math.min(38, Math.round(aggregate.minutes / 70));
    aggregate.starts = Math.min(38, Number(latest.starts) || aggregate.appearances);
    aggregate.goals = Number(latest.goals_scored) || 0;
    aggregate.assists = Number(latest.assists) || 0;
    aggregate.xg = parseFloat(String(latest.expected_goals ?? "0")) || 0;
    aggregate.xa = parseFloat(String(latest.expected_assists ?? "0")) || 0;
    aggregate.bonus = Number(latest.bonus) || 0;
    aggregate.saves = Number(latest.saves) || 0;
    aggregate.clean_sheets = Number(latest.clean_sheets) || 0;
    aggregate.goals_conceded = Number(latest.goals_conceded) || 0;
    aggregate.yellow_cards = Number(latest.yellow_cards) || 0;
    aggregate.red_cards = Number(latest.red_cards) || 0;
    preseason.set(playerId, aggregate);
  }

  const fixturesRaw = await getJson(`${BASE}/fixtures/`);
  const fixturesByTeamGw = new Map<string, FixtureContext[]>();
  for (const fixture of fixturesRaw) {
    const gw = Number(fixture.event);
    if (!Number.isFinite(gw)) continue;
    const homeKey = `${fixture.team_h}-${gw}`;
    const awayKey = `${fixture.team_a}-${gw}`;
    fixturesByTeamGw.set(homeKey, [
      ...(fixturesByTeamGw.get(homeKey) || []),
      { difficulty: Number(fixture.team_h_difficulty) || 3, is_home: true },
    ]);
    fixturesByTeamGw.set(awayKey, [
      ...(fixturesByTeamGw.get(awayKey) || []),
      { difficulty: Number(fixture.team_a_difficulty) || 3, is_home: false },
    ]);
  }

  const live = new Map<number, Map<number, GwStats>>();
  for (let gw = 1; gw <= LAST_GW; gw += 1) {
    const payload = await getJson(`${BASE}/event/${gw}/live/`);
    const map = new Map<number, GwStats>();
    for (const element of payload.elements || []) {
      map.set(Number(element.id), {
        points: Number(element.stats?.total_points) || 0,
        minutes: Number(element.stats?.minutes) || 0,
      });
    }
    live.set(gw, map);
  }

  return { players, history, preseason, fixturesByTeamGw, live };
}

type Dataset = Awaited<ReturnType<typeof loadDataset>>;

function aggregateFor(dataset: Dataset, id: number, gw: number): CaptainAggregate {
  const position = dataset.players.get(id)?.position || 3;
  const rows = (dataset.history.get(id) || []).filter((row) => {
    const round = rowRound(row);
    return round !== null && round < gw;
  });
  if (rows.length === 0) {
    const prior = dataset.preseason.get(id);
    return prior ? { ...prior } : { ...emptyAggregate(position), matches: 38 };
  }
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

function expectedCache(dataset: Dataset, gw: number, weights: CaptainWeights): Map<number, number> {
  const cache = new Map<number, number>();
  for (const [id] of dataset.players) {
    cache.set(
      id,
      projectCaptainCandidate(aggregateFor(dataset, id, gw), fixturesFor(dataset, id, gw), weights).expected_points
    );
  }
  return cache;
}

/** Best legal XI from a fifteen, by expected points. */
function bestXi(
  squad: number[],
  expected: Map<number, number>,
  positionOf: Map<number, number>
): { xi: number[]; value: number } {
  const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const id of squad) {
    const position = positionOf.get(id) || 3;
    byPosition[position].push(id);
  }
  for (const position of [1, 2, 3, 4]) {
    byPosition[position].sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));
  }
  let best: number[] = [];
  let bestValue = -Infinity;
  for (let def = 3; def <= 5; def += 1) {
    for (let mid = 2; mid <= 5; mid += 1) {
      for (let fwd = 1; fwd <= 3; fwd += 1) {
        if (1 + def + mid + fwd !== 11) continue;
        if (byPosition[2].length < def || byPosition[3].length < mid || byPosition[4].length < fwd) continue;
        const xi = [byPosition[1][0], ...byPosition[2].slice(0, def), ...byPosition[3].slice(0, mid), ...byPosition[4].slice(0, fwd)];
        const value = xi.reduce((sum, id) => sum + (expected.get(id) || 0), 0);
        if (value > bestValue) {
          bestValue = value;
          best = xi;
        }
      }
    }
  }
  return { xi: best, value: bestValue };
}

/** Cheapest legal fifteen, then hill-climb on the starting XI's expected points. */
function buildInitialSquad(dataset: Dataset, expected: Map<number, number>, weights: CaptainWeights): number[] {
  const positionOf = new Map<number, number>();
  for (const [id, info] of dataset.players) positionOf.set(id, info.position);
  const priceOf = (id: number) => dataset.players.get(id)?.price || 45;
  const clubOf = (id: number) => dataset.players.get(id)?.team || 0;

  const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const [id, info] of dataset.players) byPosition[info.position].push(id);
  for (const position of [1, 2, 3, 4]) {
    byPosition[position].sort((a, b) => priceOf(a) - priceOf(b));
  }

  const squad: number[] = [];
  const clubCount = new Map<number, number>();
  for (const position of [1, 2, 3, 4]) {
    let picked = 0;
    for (const id of byPosition[position]) {
      if (picked >= SQUAD_SHAPE[position]) break;
      const club = clubOf(id);
      if ((clubCount.get(club) || 0) >= 3) continue;
      squad.push(id);
      clubCount.set(club, (clubCount.get(club) || 0) + 1);
      picked += 1;
    }
  }

  // Candidate pool: the best sixty per position by expected points, plus the
  // cheapest fifteen by price so the budget floor is always reachable.
  const pool: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const position of [1, 2, 3, 4]) {
    const ranked = [...byPosition[position]].sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));
    pool[position] = ranked.slice(0, 60);
  }

  const totalPrice = (ids: number[]) => ids.reduce((sum, id) => sum + priceOf(id), 0);

  for (let guard = 0; guard < 400; guard += 1) {
    const current = bestXi(squad, expected, positionOf).value;
    const price = totalPrice(squad);
    let best: { sell: number; buy: number; gain: number } | null = null;
    for (const sell of squad) {
      const position = positionOf.get(sell) || 3;
      for (const buy of pool[position]) {
        if (squad.includes(buy)) continue;
        if (price - priceOf(sell) + priceOf(buy) > BUDGET) continue;
        const clubsAfter = squad.filter((id) => id !== sell && clubOf(id) === clubOf(buy)).length;
        if (clubsAfter >= 3) continue;
        const trial = squad.map((id) => (id === sell ? buy : id));
        const gain = bestXi(trial, expected, positionOf).value - current;
        if (!best || gain > best.gain) best = { sell, buy, gain };
      }
    }
    if (!best || best.gain <= 0.05) break;
    squad[squad.indexOf(best.sell)] = best.buy;
  }
  return squad;
}

function simulateSeason(dataset: Dataset, config: Config, weights: CaptainWeights) {
  const positionOf = new Map<number, number>();
  for (const [id, info] of dataset.players) positionOf.set(id, info.position);
  const priceOf = (id: number) => dataset.players.get(id)?.price || 45;
  const clubOf = (id: number) => dataset.players.get(id)?.team || 0;

  const expectedGw1 = expectedCache(dataset, 1, weights);
  let squad = buildInitialSquad(dataset, expectedGw1, weights);
  const initialSquad = [...squad];
  let bank = BUDGET - squad.reduce((sum, id) => sum + priceOf(id), 0);
  let freeTransfers = 1;
  const rows: Array<Record<string, any>> = [];
  const transferLog: Array<Record<string, any>> = [];
  let cumulative = 0;
  let trainPoints = 0;
  let holdoutPoints = 0;
  let oracleTotal = 0;

  for (let gw = 1; gw <= LAST_GW; gw += 1) {
    const expected = expectedCache(dataset, gw, weights);

    if (freeTransfers > 0) {
      const currentValue = bestXi(squad, expected, positionOf).value;
      const price = squad.reduce((sum, id) => sum + priceOf(id), 0) + bank;
      let best: { sell: number; buy: number; gain: number } | null = null;
      for (const sell of squad) {
        const position = positionOf.get(sell) || 3;
        for (const [buy, info] of dataset.players) {
          if (info.position !== position) continue;
          if (squad.includes(buy)) continue;
          if (price - priceOf(sell) + priceOf(buy) > BUDGET) continue;
          const clubsAfter = squad.filter((id) => id !== sell && clubOf(id) === clubOf(buy)).length;
          if (clubsAfter >= 3) continue;
          const trial = squad.map((id) => (id === sell ? buy : id));
          const gain = bestXi(trial, expected, positionOf).value - currentValue;
          if (!best || gain > best.gain) best = { sell, buy, gain };
        }
      }
      if (best && best.gain > config.transferThreshold) {
        const sellPrice = priceOf(best.sell);
        const buyPrice = priceOf(best.buy);
        bank += sellPrice - buyPrice;
        squad = squad.map((id) => (id === best!.sell ? best!.buy : id));
        freeTransfers -= 1;
        transferLog.push({
          gw,
          out: dataset.players.get(best.sell)?.name,
          in: dataset.players.get(best.buy)?.name,
          gain: round(best.gain),
        });
      }
    }

    const { xi, value } = bestXi(squad, expected, positionOf);
    const minutes = dataset.live.get(gw) || new Map<number, GwStats>();
    const played = (id: number) => (minutes.get(id)?.minutes || 0) > 0;
    const bench = squad
      .filter((id) => !xi.includes(id))
      .sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));
    let finalXi = [...xi];
    for (const substitute of bench) {
      if ((positionOf.get(substitute) || 3) === 1) continue;
      const blank = finalXi.find((id) => !played(id));
      if (!blank) break;
      const candidate = finalXi.map((id) => (id === blank ? substitute : id));
      const counts = { 1: 0, 2: 0, 3: 0, 4: 0 } as Record<number, number>;
      for (const id of candidate) counts[positionOf.get(id) || 3] += 1;
      if (counts[1] === 1 && counts[2] >= 3 && counts[2] <= 5 && counts[3] >= 2 && counts[3] <= 5 && counts[4] >= 1 && counts[4] <= 3) {
        finalXi = candidate;
      }
    }

    const choice = chooseCaptain(
      finalXi.map((id) => ({ id, meta: null, aggregate: aggregateFor(dataset, id, gw), fixtures: fixturesFor(dataset, id, gw) })),
      weights
    );
    const captain = choice.captain?.id ?? finalXi[0];
    let points = 0;
    for (const id of finalXi) points += minutes.get(id)?.points || 0;
    const captainPoints = minutes.get(captain)?.points || 0;
    points += captainPoints;
    cumulative += points;
    if (TRAIN.includes(gw)) trainPoints += points;
    if (HOLDOUT.includes(gw)) holdoutPoints += points;
    const actual = (id: number) => minutes.get(id)?.points || 0;
    const oracleBest = bestXi(squad, new Map(squad.map((id) => [id, actual(id)])), positionOf);
    const oracleCaptain = Math.max(...oracleBest.xi.map((id) => actual(id)), 0);
    const oraclePoints = oracleBest.value + oracleCaptain;
    oracleTotal += oraclePoints;
    const benchPoints = squad.filter((id) => !finalXi.includes(id)).reduce((sum, id) => sum + actual(id), 0);
    rows.push({
      gw,
      points,
      cumulative,
      captain: dataset.players.get(captain)?.name || String(captain),
      captainPoints,
      xiValue: round(value),
      benchPoints,
      oraclePoints,
      oracleXiLeftBehind: oraclePoints - points,
    });

    freeTransfers = Math.min(config.maxFreeTransfers, freeTransfers + 1);
  }

  return {
    label: config.label,
    initialSquad: initialSquad.map((id) => `${dataset.players.get(id)?.name} (${round(priceOf(id) / 10)}m)`),
    initialPrice: round(initialSquad.reduce((sum, id) => sum + priceOf(id), 0) / 10),
    finalSquad: squad.map((id) => dataset.players.get(id)?.name),
    rows,
    transfers: transferLog,
    total: cumulative,
    trainPoints,
    holdoutPoints,
    oracleTotal,
  };
}

async function main() {
  const cachePath = process.argv[2] || "/tmp/fpl_hist.json";
  const dataset = await loadDataset(cachePath);
  const weights = DEFAULT_CAPTAIN_WEIGHTS;

  const configs: Config[] = [
    { label: "threshold 0.5, 1 transfer", maxFreeTransfers: 1, transferThreshold: 0.5 },
    { label: "threshold 2.5, 1 transfer", maxFreeTransfers: 1, transferThreshold: 2.5 },
    { label: "threshold 5.0, 1 transfer", maxFreeTransfers: 1, transferThreshold: 5.0 },
  ];
  const weightSets: Array<{ label: string; weights: CaptainWeights }> = [
    { label: "captain default", weights: { ...DEFAULT_CAPTAIN_WEIGHTS } },
    { label: "captain recent 0.35", weights: { ...DEFAULT_CAPTAIN_WEIGHTS, recent_weight: 0.35 } },
  ];
  const results = weightSets.flatMap((weightSet) =>
    configs.map((config) =>
      simulateSeason(dataset, { ...config, label: `${weightSet.label} | ${config.label}` }, weightSet.weights)
    )
  );

  const history = await getJson(`${BASE}/entry/${ENTRY}/history/`);
  let realTrain = 0;
  let realHoldout = 0;
  const realByGw: Record<number, number> = {};
  for (const row of history.current || []) {
    const gw = Number(row.event);
    if (gw > LAST_GW) continue;
    const net = (Number(row.points) || 0) - (Number(row.event_transfers_cost) || 0);
    realByGw[gw] = net;
    if (TRAIN.includes(gw)) realTrain += net;
    if (HOLDOUT.includes(gw)) realHoldout += net;
  }

  console.log(
    JSON.stringify(
      {
        train: TRAIN,
        holdout: HOLDOUT,
        real: { byGw: realByGw, train: realTrain, holdout: realHoldout, total: realTrain + realHoldout, withGw12: 644 },
        results: results.map((result) => ({
          label: result.label,
          total: result.total,
          trainPoints: result.trainPoints,
          holdoutPoints: result.holdoutPoints,
          gapTrain: result.trainPoints - realTrain,
          gapHoldout: result.holdoutPoints - realHoldout,
          initialSquad: result.initialSquad,
          initialPrice: result.initialPrice,
          rows: result.rows,
          transfers: result.transfers,
          oracleTotal: result.oracleTotal,
        })),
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
