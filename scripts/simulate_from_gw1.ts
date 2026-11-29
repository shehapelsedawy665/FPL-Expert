/**
 * Full-season simulation from gameweek 1.
 *
 * The model builds its own fifteen from scratch before GW1 (100m budget, 2 GK /
 * 5 DEF / 5 MID / 3 FWD, at most three per club) and then manages every finished
 * gameweek: one free transfer, a legal XI, bench auto-subs and a captain from the
 * captaincy model.
 *
 * Where the data comes from:
 *  - before GW1 there is no current-season data, so the squad is built from the
 *    previous season (2025/26) aggregates in history_past. That is a real prior,
 *    but it means a player with no Premier League history (a new signing, a
 *    promoted-team player, a youth graduate) scores nothing and cannot be picked;
 *  - from GW2 on, the model only uses matches from gameweeks before the one it
 *    is deciding, falling back to the previous season when a player has none yet.
 *
 * Prices are today's prices, because FPL publishes no point-in-time price, so
 * budget compliance is approximate.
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

interface GwStats {
  points: number;
  minutes: number;
}

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "FPL-Expert-season-sim/1.0" },
  });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.json();
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

interface PlayerInfo {
  name: string;
  position: number;
  team: number;
  cost: number;
}

interface Dataset {
  players: Map<number, PlayerInfo>;
  history: Map<number, Array<Record<string, any>>>;
  preseason: Map<number, CaptainAggregate>;
  fixturesByTeamGw: Map<string, FixtureContext[]>;
  live: Map<number, Map<number, GwStats>>;
}

function rowRound(row: Record<string, any>): number | null {
  if (typeof row.round === "number") return row.round;
  if (typeof row.event === "number") return row.event;
  return null;
}

async function loadDataset(cachePath: string, lastGw: number): Promise<Dataset> {
  const fs = await import("node:fs");
  const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const players = new Map<number, PlayerInfo>();
  for (const element of cached.bootstrap.elements || []) {
    players.set(Number(element.id), {
      name: String(element.web_name),
      position: Number(element.element_type),
      team: Number(element.team),
      cost: Number(element.now_cost),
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
    const position = players.get(playerId)?.position || 3;
    if (!latest) {
      preseason.set(playerId, { ...emptyAggregate(position), matches: 38 });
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
  for (let gw = 1; gw <= lastGw; gw += 1) {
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

function expectedFor(dataset: Dataset, id: number, gw: number, weights: CaptainWeights): number {
  return projectCaptainCandidate(aggregateFor(dataset, id, gw), fixturesFor(dataset, id, gw), weights).expected_points;
}

/** Cheapest legal fifteen, then greedy upgrades by expected points. */
function buildInitialSquad(dataset: Dataset, gw: number, weights: CaptainWeights): number[] {
  const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const [id, info] of dataset.players) byPosition[info.position].push(id);
  for (const position of [1, 2, 3, 4]) byPosition[position].sort((a, b) => (dataset.players.get(a)?.cost || 0) - (dataset.players.get(b)?.cost || 0));

  const squad: number[] = [];
  const clubCount = new Map<number, number>();
  for (const position of [1, 2, 3, 4]) {
    let picked = 0;
    for (const id of byPosition[position]) {
      if (picked >= SQUAD_SHAPE[position]) break;
      const club = dataset.players.get(id)?.team || 0;
      if ((clubCount.get(club) || 0) >= 3) continue;
      squad.push(id);
      clubCount.set(club, (clubCount.get(club) || 0) + 1);
      picked += 1;
    }
  }

  const cost = () => squad.reduce((sum, id) => sum + (dataset.players.get(id)?.cost || 0), 0);
  const score = () => squad.reduce((sum, id) => sum + expectedFor(dataset, id, gw, weights), 0);

  for (let guard = 0; guard < 200; guard += 1) {
    const currentScore = score();
    const currentCost = cost();
    let best: { sell: number; buy: number; gain: number } | null = null;
    for (const sell of squad) {
      const sellInfo = dataset.players.get(sell);
      if (!sellInfo) continue;
      for (const [buy, buyInfo] of dataset.players) {
        if (squad.includes(buy)) continue;
        if (buyInfo.position !== sellInfo.position) continue;
        if (currentCost - sellInfo.cost + buyInfo.cost > BUDGET) continue;
        const clubs = [...squad].filter((id) => id !== sell).map((id) => dataset.players.get(id)?.team);
        const clubCountAfter = clubs.filter((team) => team === buyInfo.team).length;
        if (clubCountAfter >= 3) continue;
        const gain = expectedFor(dataset, buy, gw, weights) - expectedFor(dataset, sell, gw, weights);
        if (!best || gain > best.gain) best = { sell, buy, gain };
      }
    }
    if (!best || best.gain <= 0.05) break;
    squad[squad.indexOf(best.sell)] = best.buy;
  }
  return squad;
}

function pickXi(
  dataset: Dataset,
  squad: number[],
  gw: number,
  weights: CaptainWeights
): { xi: number[]; bench: number[] } {
  const expected = new Map<number, number>();
  for (const id of squad) expected.set(id, expectedFor(dataset, id, gw, weights));
  const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const id of squad) byPosition[dataset.players.get(id)?.position || 3].push(id);
  for (const position of [1, 2, 3, 4]) byPosition[position].sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));

  let bestXi: number[] = [];
  let bestScore = -Infinity;
  for (let def = 3; def <= 5; def += 1) {
    for (let mid = 2; mid <= 5; mid += 1) {
      for (let fwd = 1; fwd <= 3; fwd += 1) {
        if (1 + def + mid + fwd !== 11) continue;
        if (byPosition[2].length < def || byPosition[3].length < mid || byPosition[4].length < fwd) continue;
        const xi = [byPosition[1][0], ...byPosition[2].slice(0, def), ...byPosition[3].slice(0, mid), ...byPosition[4].slice(0, fwd)];
        const total = xi.reduce((sum, id) => sum + (expected.get(id) || 0), 0);
        if (total > bestScore) {
          bestScore = total;
          bestXi = xi;
        }
      }
    }
  }
  const bench = squad
    .filter((id) => !bestXi.includes(id))
    .sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));
  return { xi: bestXi, bench };
}

function simulateSeason(dataset: Dataset, transfersPerGw: number, lastGw: number, weights: CaptainWeights) {
  let squad = buildInitialSquad(dataset, 1, weights);
  const initialSquad = [...squad];
  let bank = BUDGET - squad.reduce((sum, id) => sum + (dataset.players.get(id)?.cost || 0), 0);
  const rows: Array<Record<string, any>> = [];
  let cumulative = 0;

  for (let gw = 1; gw <= lastGw; gw += 1) {
    for (let move = 0; move < transfersPerGw; move += 1) {
      const clubCount = new Map<number, number>();
      for (const id of squad) {
        const team = dataset.players.get(id)?.team || 0;
        clubCount.set(team, (clubCount.get(team) || 0) + 1);
      }
      let best: { sell: number; buy: number; gain: number } | null = null;
      for (const sell of squad) {
        const sellInfo = dataset.players.get(sell);
        if (!sellInfo) continue;
        for (const [buy, buyInfo] of dataset.players) {
          if (squad.includes(buy)) continue;
          if (buyInfo.position !== sellInfo.position) continue;
          if (buyInfo.cost > sellInfo.cost + bank) continue;
          const clubs = clubCount.get(buyInfo.team) || 0;
          if (buyInfo.team !== sellInfo.team && clubs >= 3) continue;
          const gain = expectedFor(dataset, buy, gw, weights) - expectedFor(dataset, sell, gw, weights);
          if (!best || gain > best.gain) best = { sell, buy, gain };
        }
      }
      if (!best || best.gain <= 0.1) break;
      const sellInfo = dataset.players.get(best.sell)!;
      const buyInfo = dataset.players.get(best.buy)!;
      bank += sellInfo.cost - buyInfo.cost;
      squad = squad.map((id) => (id === best!.sell ? best!.buy : id));
    }

    const { xi, bench } = pickXi(dataset, squad, gw, weights);
    const minutes = dataset.live.get(gw) || new Map<number, GwStats>();
    const played = (id: number) => (minutes.get(id)?.minutes || 0) > 0;
    let finalXi = [...xi];
    for (const substitute of bench) {
      if ((dataset.players.get(substitute)?.position || 3) === 1) continue;
      const blank = finalXi.find((id) => !played(id));
      if (!blank) break;
      const candidate = finalXi.map((id) => (id === blank ? substitute : id));
      const counts = { 1: 0, 2: 0, 3: 0, 4: 0 } as Record<number, number>;
      for (const id of candidate) counts[dataset.players.get(id)?.position || 3] += 1;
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
    rows.push({
      gw,
      points,
      cumulative,
      captain: dataset.players.get(captain)?.name || String(captain),
      captainPoints,
    });
  }

  return {
    initialSquad: initialSquad.map((id) => `${dataset.players.get(id)?.name} (${round((dataset.players.get(id)?.cost || 0) / 10)}m)`),
    initialCost: round(initialSquad.reduce((sum, id) => sum + (dataset.players.get(id)?.cost || 0), 0) / 10),
    finalSquad: squad.map((id) => dataset.players.get(id)?.name),
    rows,
    total: cumulative,
  };
}

async function main() {
  const cachePath = process.argv[2] || "/tmp/fpl_hist.json";
  const lastGw = 11;
  const dataset = await loadDataset(cachePath, lastGw);
  const weights = DEFAULT_CAPTAIN_WEIGHTS;

  const oneTransfer = simulateSeason(dataset, 1, lastGw, weights);
  const twoTransfers = simulateSeason(dataset, 2, lastGw, weights);
  const history = await getJson(`${BASE}/entry/${ENTRY}/history/`);
  const realByGw: Record<number, number> = {};
  let realTotal = 0;
  for (const row of history.current || []) {
    const gw = Number(row.event);
    if (gw > lastGw) continue;
    const net = (Number(row.points) || 0) - (Number(row.event_transfers_cost) || 0);
    realByGw[gw] = net;
    realTotal += net;
  }

  console.log(
    JSON.stringify(
      {
        window: `1-${lastGw}`,
        assumptions: [
          "squad built before GW1 from last season's aggregates only (history_past)",
          "players with no Premier League history score zero and cannot be picked",
          "from GW2 on, only earlier gameweeks are used, with last season as the fallback",
          "today's prices, so the 100m budget is approximate",
          "one free transfer per gameweek, no hits, no chips, bench auto-subs on",
        ],
        initialSquad: oneTransfer.initialSquad,
        initialCost: oneTransfer.initialCost,
        variants: [
          { label: "model, 1 transfer per GW", total: oneTransfer.total, rows: oneTransfer.rows, finalSquad: oneTransfer.finalSquad },
          { label: "model, 2 transfers per GW", total: twoTransfers.total, rows: twoTransfers.rows, finalSquad: twoTransfers.finalSquad },
        ],
        real: { total: realTotal, byGw: realByGw, withGw12: 644 },
        gap: { oneTransfer: oneTransfer.total - realTotal, twoTransfers: twoTransfers.total - realTotal },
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
