/**
 * Full-season simulation, version 3: event-based expected points.
 *
 * Same protocol as version 2 (squad built before GW1 from prior information,
 * one free transfer per gameweek, legal XI, bench auto-subs, captain from the
 * projections), but the projection is now the event-based engine in
 * services/xp_engine.ts: team attack and defence ratings fitted on team expected
 * goals, Poisson scorelines, recency-weighted player rates with shrinkage, a
 * separate minutes model, and points assembled event by event.
 *
 * Tuning window GW1-6, held out GW7-11.
 *
 * Run: npx tsx scripts/simulate_v3.ts [cachePath]
 */

import {
  buildTeamRatings,
  bandPrior,
  expectedGoalsForFixture,
  projectPlayerFixture,
  rateFromMatches,
  seasonPrior,
  MatchSample,
  PriorRates,
  TeamMatchSample,
  TeamRatings,
} from "../services/xp_engine";

const BASE = "https://fantasy.premierleague.com/api";
const ENTRY = 4107702;
const SQUAD_SHAPE: Record<number, number> = { 1: 2, 2: 5, 3: 5, 4: 3 };
const BUDGET = 1000;
const TRAIN = [1, 2, 3, 4, 5, 6];
const HOLDOUT = [7, 8, 9, 10, 11];
const LAST_GW = 11;
const POSITION_CAPTAIN_MULTIPLIER: Record<number, number> = { 1: 0.75, 2: 0.88, 3: 1, 4: 1.05 };

interface PlayerInfo {
  name: string;
  position: number;
  team: number;
  price: number;
}

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "FPL-Expert-season-sim/3.0" },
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

function toSample(row: Record<string, any>): MatchSample {
  const number = (value: any) => {
    const parsed = typeof value === "string" ? parseFloat(value) : Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return {
    round: Number(rowRound(row)) || 0,
    minutes: number(row.minutes),
    starts: number(row.starts),
    xg: number(row.expected_goals),
    xa: number(row.expected_assists),
    goals: number(row.goals_scored),
    assists: number(row.assists),
    bonus: number(row.bonus),
    saves: number(row.saves),
    clean_sheets: number(row.clean_sheets),
    goals_conceded: number(row.goals_conceded),
    defensive_contribution: number(row.defensive_contribution),
    yellow_cards: number(row.yellow_cards),
    red_cards: number(row.red_cards),
  };
}

interface Dataset {
  players: Map<number, PlayerInfo>;
  history: Map<number, Array<Record<string, any>>>;
  priors: Map<number, PriorRates>;
  fixturesByTeamGw: Map<string, Array<{ opponent: number; is_home: boolean }>>;
  live: Map<number, Map<number, { points: number; minutes: number }>>;
}

async function loadDataset(cachePath: string): Promise<Dataset> {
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
      price,
    });
  }

  const history = new Map<number, Array<Record<string, any>>>();
  const priors = new Map<number, PriorRates>();
  for (const [id, payload] of Object.entries(cached.history || {})) {
    const playerId = Number(id);
    const data = payload as any;
    const rows = data?.history || [];
    history.set(playerId, rows);
    const past = Array.isArray(data?.history_past) ? data.history_past : [];
    const latest = past[past.length - 1];
    const info = players.get(playerId);
    const position = info?.position || 3;
    if (!latest) {
      priors.set(playerId, bandPrior(position, info?.price || 45));
      continue;
    }
    const nineties = (Number(latest.minutes) || 0) / 90;
    priors.set(
      playerId,
      seasonPrior(
        position,
        info?.price || 45,
        {
          minutes: Number(latest.minutes) || 0,
          xg: parseFloat(String(latest.expected_goals ?? "0")) || 0,
          xa: parseFloat(String(latest.expected_assists ?? "0")) || 0,
          bonus: Number(latest.bonus) || 0,
          saves: Number(latest.saves) || 0,
          starts: Number(latest.starts) || 0,
          dc: Number(latest.defensive_contribution) || 0,
          matches: nineties > 0 ? Math.min(38, Math.round(nineties)) : 0,
        }
      )
    );
  }

  const fixturesRaw = await getJson(`${BASE}/fixtures/`);
  const fixturesByTeamGw = new Map<string, Array<{ opponent: number; is_home: boolean }>>();
  for (const fixture of fixturesRaw) {
    const gw = Number(fixture.event);
    if (!Number.isFinite(gw)) continue;
    const homeKey = `${fixture.team_h}-${gw}`;
    const awayKey = `${fixture.team_a}-${gw}`;
    fixturesByTeamGw.set(homeKey, [...(fixturesByTeamGw.get(homeKey) || []), { opponent: Number(fixture.team_a), is_home: true }]);
    fixturesByTeamGw.set(awayKey, [...(fixturesByTeamGw.get(awayKey) || []), { opponent: Number(fixture.team_h), is_home: false }]);
  }

  const live = new Map<number, Map<number, { points: number; minutes: number }>>();
  for (let gw = 1; gw <= LAST_GW; gw += 1) {
    const payload = await getJson(`${BASE}/event/${gw}/live/`);
    const map = new Map<number, { points: number; minutes: number }>();
    for (const element of payload.elements || []) {
      map.set(Number(element.id), {
        points: Number(element.stats?.total_points) || 0,
        minutes: Number(element.stats?.minutes) || 0,
      });
    }
    live.set(gw, map);
  }

  return { players, history, priors, fixturesByTeamGw, live };
}

function teamRatingsFor(dataset: Dataset, gw: number): TeamRatings {
  const xgByFixtureTeam = new Map<string, number>();
  for (const [id, rows] of dataset.history) {
    const team = dataset.players.get(id)?.team;
    if (team === undefined) continue;
    for (const row of rows) {
      const roundNumber = rowRound(row);
      if (roundNumber === null || roundNumber >= gw) continue;
      const fixture = Number(row.fixture);
      if (!Number.isFinite(fixture)) continue;
      const key = `${fixture}-${team}`;
      xgByFixtureTeam.set(key, (xgByFixtureTeam.get(key) || 0) + (parseFloat(String(row.expected_goals ?? "0")) || 0));
    }
  }

  const samples: TeamMatchSample[] = [];
  const seen = new Set<string>();
  for (const [id, rows] of dataset.history) {
    const team = dataset.players.get(id)?.team;
    if (team === undefined) continue;
    for (const row of rows) {
      const roundNumber = rowRound(row);
      if (roundNumber === null || roundNumber >= gw) continue;
      const fixture = Number(row.fixture);
      if (!Number.isFinite(fixture)) continue;
      const key = `${fixture}-${team}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const opponent = Number(row.opponent_team);
      const xgFor = xgByFixtureTeam.get(key) || 0;
      const xgAgainst = xgByFixtureTeam.get(`${fixture}-${opponent}`) || 0;
      samples.push({
        team,
        opponent,
        wasHome: Boolean(row.was_home),
        xgFor,
        xgAgainst,
        goalsFor: Number(row.team_h_score ?? 0) > 0 || Number(row.team_a_score ?? 0) > 0 ? (Boolean(row.was_home) ? Number(row.team_h_score) : Number(row.team_a_score)) : 0,
        goalsAgainst: Boolean(row.was_home) ? Number(row.team_a_score) : Number(row.team_h_score),
        round: roundNumber,
      });
    }
  }
  return buildTeamRatings(samples);
}

function expectedPointsFor(dataset: Dataset, gw: number): Map<number, number> {
  const ratings = teamRatingsFor(dataset, gw);
  const samplesBefore = new Map<number, MatchSample[]>();
  for (const [id, rows] of dataset.history) {
    samplesBefore.set(
      id,
      rows
        .filter((row) => {
          const roundNumber = rowRound(row);
          return roundNumber !== null && roundNumber < gw;
        })
        .map(toSample)
    );
  }

  // Team totals of the same rates, so a player's share of his team's goals is fair.
  const ratesById = new Map<number, ReturnType<typeof rateFromMatches>>();
  const teamXgParts = new Map<number, number[]>();
  const teamXaParts = new Map<number, number[]>();
  for (const [id, info] of dataset.players) {
    const samples = samplesBefore.get(id) || [];
    const prior = dataset.priors.get(id) || bandPrior(info.position, info.price);
    const rates = rateFromMatches(samples, prior);
    ratesById.set(id, rates);
    teamXgParts.set(info.team, [...(teamXgParts.get(info.team) || []), rates.xg90 * rates.startShare]);
    teamXaParts.set(info.team, [...(teamXaParts.get(info.team) || []), rates.xa90 * rates.startShare]);
  }
  // The team's output belongs to the eleven who start, so the denominator is the
  // sum of the eleven largest contributions, not the whole squad's.
  const topElevenSum = (parts: number[] | undefined): number =>
    (parts || []).sort((a, b) => b - a).slice(0, 11).reduce((sum, value) => sum + value, 0);
  const teamXg90 = new Map<number, number>();
  const teamXa90 = new Map<number, number>();
  for (const [team, parts] of teamXgParts) teamXg90.set(team, topElevenSum(parts));
  for (const [team, parts] of teamXaParts) teamXa90.set(team, topElevenSum(parts));

  const out = new Map<number, number>();
  for (const [id, info] of dataset.players) {
    const fixtures = dataset.fixturesByTeamGw.get(`${info.team}-${gw}`) || [];
    if (fixtures.length === 0) {
      out.set(id, 0);
      continue;
    }
    let total = 0;
    for (const fixture of fixtures) {
      const goals = fixture.is_home
        ? expectedGoalsForFixture(info.team, fixture.opponent, ratings).home
        : expectedGoalsForFixture(fixture.opponent, info.team, ratings).away;
      const goalsAgainst = fixture.is_home
        ? expectedGoalsForFixture(info.team, fixture.opponent, ratings).away
        : expectedGoalsForFixture(fixture.opponent, info.team, ratings).home;
      const projection = projectPlayerFixture({
        position: info.position,
        rates: ratesById.get(id)!,
        goalsFor: goals,
        goalsAgainst,
        teamGoalsPerMatch: Math.max(0.5, ratings.leagueAverageGoals * (ratings.attack.get(info.team) ?? 1)),
      });
      total += projection.expected_points;
    }
    out.set(id, total);
  }
  return out;
}

function bestXi(
  squad: number[],
  expected: Map<number, number>,
  positionOf: Map<number, number>
): { xi: number[]; value: number } {
  const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const id of squad) byPosition[positionOf.get(id) || 3].push(id);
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

function buildInitialSquad(dataset: Dataset, expected: Map<number, number>, positionOf: Map<number, number>): number[] {
  const priceOf = (id: number) => dataset.players.get(id)?.price || 45;
  const clubOf = (id: number) => dataset.players.get(id)?.team || 0;
  const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const [id, info] of dataset.players) byPosition[info.position].push(id);
  for (const position of [1, 2, 3, 4]) byPosition[position].sort((a, b) => priceOf(a) - priceOf(b));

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

  const pool: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const position of [1, 2, 3, 4]) {
    pool[position] = [...byPosition[position]].sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0)).slice(0, 60);
  }
  const totalPrice = (ids: number[]) => ids.reduce((sum, id) => sum + priceOf(id), 0);

  // Hill-climb, then restart from random legal squads and keep the best, because
  // a single climb from the cheapest fifteen gets stuck in a local optimum.
  const climb = (start: number[]): number[] => {
    let current = [...start];
    for (let guard = 0; guard < 400; guard += 1) {
      const value = bestXi(current, expected, positionOf).value;
      const price = totalPrice(current);
      let best: { sell: number; buy: number; gain: number } | null = null;
      for (const sell of current) {
        const position = positionOf.get(sell) || 3;
        for (const buy of pool[position]) {
          if (current.includes(buy)) continue;
          if (price - priceOf(sell) + priceOf(buy) > BUDGET) continue;
          if (current.filter((id) => id !== sell && clubOf(id) === clubOf(buy)).length >= 3) continue;
          const trial = current.map((id) => (id === sell ? buy : id));
          const gain = bestXi(trial, expected, positionOf).value - value;
          if (!best || gain > best.gain) best = { sell, buy, gain };
        }
      }
      if (!best || best.gain <= 0.02) break;
      current[current.indexOf(best.sell)] = best.buy;
    }
    return current;
  };

  let bestSquad = climb(squad);
  let bestValue = bestXi(bestSquad, expected, positionOf).value;
  for (let restart = 0; restart < 24; restart += 1) {
    // random legal start: cheapest fifteen, then a handful of random swaps
    let candidate = [...squad];
    for (let swap = 0; swap < 12; swap += 1) {
      const sell = candidate[Math.floor(Math.random() * candidate.length)];
      const position = positionOf.get(sell) || 3;
      const options = pool[position].filter((id) => !candidate.includes(id));
      if (options.length === 0) continue;
      const buy = options[Math.floor(Math.random() * options.length)];
      const price = totalPrice(candidate);
      if (price - priceOf(sell) + priceOf(buy) > BUDGET) continue;
      if (candidate.filter((id) => id !== sell && clubOf(id) === clubOf(buy)).length >= 3) continue;
      candidate = candidate.map((id) => (id === sell ? buy : id));
    }
    const climbed = climb(candidate);
    const value = bestXi(climbed, expected, positionOf).value;
    if (value > bestValue) {
      bestValue = value;
      bestSquad = climbed;
    }
  }
  return bestSquad;
}

function simulateSeason(dataset: Dataset, threshold: number, label: string) {
  const positionOf = new Map<number, number>();
  for (const [id, info] of dataset.players) positionOf.set(id, info.position);
  const priceOf = (id: number) => dataset.players.get(id)?.price || 45;
  const clubOf = (id: number) => dataset.players.get(id)?.team || 0;

  const expectedGw1 = expectedPointsFor(dataset, 1);
  let squad = buildInitialSquad(dataset, expectedGw1, positionOf);
  const initialSquad = [...squad];
  let bank = BUDGET - squad.reduce((sum, id) => sum + priceOf(id), 0);
  let freeTransfers = 1;
  const rows: Array<Record<string, any>> = [];
  const transfers: Array<Record<string, any>> = [];
  let cumulative = 0;
  let trainPoints = 0;
  let holdoutPoints = 0;
  let oracleTotal = 0;

  for (let gw = 1; gw <= LAST_GW; gw += 1) {
    const expected = expectedPointsFor(dataset, gw);

    if (freeTransfers > 0) {
      const currentValue = bestXi(squad, expected, positionOf).value;
      const budget = squad.reduce((sum, id) => sum + priceOf(id), 0) + bank;
      let best: { sell: number; buy: number; gain: number } | null = null;
      for (const sell of squad) {
        const position = positionOf.get(sell) || 3;
        for (const [buy, info] of dataset.players) {
          if (info.position !== position || squad.includes(buy)) continue;
          if (budget - priceOf(sell) + priceOf(buy) > BUDGET) continue;
          if (squad.filter((id) => id !== sell && clubOf(id) === clubOf(buy)).length >= 3) continue;
          const trial = squad.map((id) => (id === sell ? buy : id));
          const gain = bestXi(trial, expected, positionOf).value - currentValue;
          if (!best || gain > best.gain) best = { sell, buy, gain };
        }
      }
      if (best && best.gain > threshold) {
        bank += priceOf(best.sell) - priceOf(best.buy);
        squad = squad.map((id) => (id === best!.sell ? best!.buy : id));
        freeTransfers -= 1;
        transfers.push({ gw, out: dataset.players.get(best.sell)?.name, in: dataset.players.get(best.buy)?.name, gain: round(best.gain) });
      }
    }

    const { xi } = bestXi(squad, expected, positionOf);
    const minutes = dataset.live.get(gw) || new Map<number, { points: number; minutes: number }>();
    const played = (id: number) => (minutes.get(id)?.minutes || 0) > 0;
    const bench = squad.filter((id) => !xi.includes(id)).sort((a, b) => (expected.get(b) || 0) - (expected.get(a) || 0));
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

    const captain = finalXi.reduce(
      (top, id) =>
        (expected.get(id) || 0) * (POSITION_CAPTAIN_MULTIPLIER[positionOf.get(id) || 3] || 1) >
        (expected.get(top) || 0) * (POSITION_CAPTAIN_MULTIPLIER[positionOf.get(top) || 3] || 1)
          ? id
          : top,
      finalXi[0]
    );

    const actual = (id: number) => minutes.get(id)?.points || 0;
    let points = 0;
    for (const id of finalXi) points += actual(id);
    points += actual(captain);
    cumulative += points;
    if (TRAIN.includes(gw)) trainPoints += points;
    if (HOLDOUT.includes(gw)) holdoutPoints += points;

    const oracleBest = bestXi(squad, new Map(squad.map((id) => [id, actual(id)])), positionOf);
    const oraclePoints = oracleBest.value + Math.max(...oracleBest.xi.map((id) => actual(id)), 0);
    oracleTotal += oraclePoints;

    rows.push({
      gw,
      points,
      cumulative,
      captain: dataset.players.get(captain)?.name || String(captain),
      captainPoints: actual(captain),
      oraclePoints,
    });

    freeTransfers = 1;
  }

  return {
    label,
    initialSquad: initialSquad.map((id) => `${dataset.players.get(id)?.name} (${round(priceOf(id) / 10)}m)`),
    initialPrice: round(initialSquad.reduce((sum, id) => sum + priceOf(id), 0) / 10),
    rows,
    transfers,
    total: cumulative,
    trainPoints,
    holdoutPoints,
    oracleTotal,
  };
}

async function main() {
  const cachePath = process.argv[2] || "/tmp/fpl_hist.json";
  const dataset = await loadDataset(cachePath);
  const results = [
    simulateSeason(dataset, 0.5, "xp engine, threshold 0.5"),
    simulateSeason(dataset, 2.5, "xp engine, threshold 2.5"),
  ];

  const history = await getJson(`${BASE}/entry/${ENTRY}/history/`);
  let realTrain = 0;
  let realHoldout = 0;
  for (const row of history.current || []) {
    const gw = Number(row.event);
    if (gw > LAST_GW) continue;
    const net = (Number(row.points) || 0) - (Number(row.event_transfers_cost) || 0);
    if (TRAIN.includes(gw)) realTrain += net;
    if (HOLDOUT.includes(gw)) realHoldout += net;
  }

  console.log(
    JSON.stringify(
      {
        train: TRAIN,
        holdout: HOLDOUT,
        real: { train: realTrain, holdout: realHoldout, total: realTrain + realHoldout, withGw12: 644 },
        results: results.map((result) => ({
          label: result.label,
          total: result.total,
          trainPoints: result.trainPoints,
          holdoutPoints: result.holdoutPoints,
          gapTrain: result.trainPoints - realTrain,
          gapHoldout: result.holdoutPoints - realHoldout,
          initialSquad: result.initialSquad,
          initialPrice: result.initialPrice,
          transfers: result.transfers,
          oracleTotal: result.oracleTotal,
          rows: result.rows,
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
