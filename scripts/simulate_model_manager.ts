/**
 * "What if he had let the model run his team?" simulation.
 *
 * The user asked: based on the model's picks versus his own picks, where would
 * he have been? So this simulates a manager who starts from HIS actual GW4
 * squad (same starting point, no squad-building bias) and then, every gameweek,
 * makes the decisions the model would have made using ONLY information
 * available before that gameweek:
 *
 *   - one free transfer per gameweek (no hits, no rollover), chosen to maximise
 *     projected points for the incoming gameweek;
 *   - a legal starting XI (1 GK, 3-5 DEF, 2-5 MID, 1-3 FWD);
 *   - the highest-projected starter captained;
 *   - bench auto-substitutions when a starter plays no minutes.
 *
 * It then scores each gameweek with the real points from event/{gw}/live and
 * compares the cumulative total with his real total and with his league
 * leaders. Overall rank is estimated by binary-searching the public Overall
 * league (id 314) standings for the page where a total lands, so the rank is
 * read from real standings rather than modelled.
 *
 * Assumptions that make this an UPPER BOUND rather than a forecast:
 *   - prices are today's prices (FPL has no point-in-time price endpoint), so
 *     budget compliance is approximate;
 *   - no chips (no wildcard, triple captain, bench boost, free hit);
 *   - no transfer hits are ever taken, so the model never pays for a 2nd move;
 *   - one transfer per gameweek only (a real manager banks them);
 *   - the projection model is the app's simple form/points/fixture blend, not
 *     an expected-points model, and at GW4 it has only three gameweeks of data.
 *
 * Run: npx tsx scripts/simulate_model_manager.ts [entryId] [firstGw] [lastGw]
 */

const BASE = "https://fantasy.premierleague.com/api";
const SQUAD_SHAPE: Record<number, number> = { 1: 2, 2: 5, 3: 5, 4: 3 };
const MAX_PER_CLUB = 3;
const BUDGET = 1000; // tenths of a million
const BENCH_ORDER = ["GK", "DEF", "MID", "FWD"];

interface GwStats {
  points: number;
  minutes: number;
}

type LiveByGw = Map<number, Map<number, GwStats>>;

interface Player {
  id: number;
  name: string;
  position: number;
  team: number;
  cost: number;
}

async function getJson(url: string): Promise<any> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "FPL-Expert-simulation/1.0" },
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

function projection(
  gw: number,
  id: number,
  gameweeks: LiveByGw,
  difficultyByTeamGw: Map<string, number>,
  teamOf: Map<number, number>
): { predicted: number; games: number } {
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
  if (available === 0 || games === 0) return { predicted: 0, games: 0 };
  const ppg = totalPoints / games;
  const form = recentGames > 0 ? recentPoints / recentGames : ppg;
  const team = teamOf.get(id);
  const difficulty = team !== undefined ? difficultyByTeamGw.get(`${team}-${gw}`) : undefined;
  const fixtureFactor =
    difficulty === undefined ? 1 : Math.max(0.85, Math.min(1.15, 1 + (3 - difficulty) * 0.08));
  const appearance = games / available;
  return { predicted: (ppg * 0.7 + form * 0.3) * appearance * fixtureFactor, games };
}

function isValidXi(counts: Record<number, number>, total: number): boolean {
  if (total !== 11) return false;
  if (counts[1] !== 1) return false;
  if (counts[2] < 3 || counts[2] > 5) return false;
  if (counts[3] < 2 || counts[3] > 5) return false;
  if (counts[4] < 1 || counts[4] > 3) return false;
  return true;
}

/** Best legal XI by projected points, brute force over formation shapes. */
function pickXi(
  squad: number[],
  positionOf: Map<number, number>,
  projected: Map<number, number>
): { xi: number[]; bench: number[]; captain: number } {
  const byPosition: Record<number, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const id of squad) {
    const position = positionOf.get(id);
    if (position && byPosition[position]) byPosition[position].push(id);
  }
  for (const position of [1, 2, 3, 4]) {
    byPosition[position].sort((a, b) => (projected.get(b) || 0) - (projected.get(a) || 0));
  }

  let best: { xi: number[]; score: number } | null = null;
  for (let def = 3; def <= 5; def += 1) {
    for (let mid = 2; mid <= 5; mid += 1) {
      for (let fwd = 1; fwd <= 3; fwd += 1) {
        const counts: Record<number, number> = { 1: 1, 2: def, 3: mid, 4: fwd };
        if (!isValidXi(counts, 1 + def + mid + fwd)) continue;
        if (byPosition[1].length < 1) continue;
        if (byPosition[2].length < def || byPosition[3].length < mid || byPosition[4].length < fwd) continue;
        const xi = [
          byPosition[1][0],
          ...byPosition[2].slice(0, def),
          ...byPosition[3].slice(0, mid),
          ...byPosition[4].slice(0, fwd),
        ];
        const score = xi.reduce((sum, id) => sum + (projected.get(id) || 0), 0);
        if (!best || score > best.score) best = { xi, score };
      }
    }
  }
  if (!best) throw new Error("no legal XI could be formed");
  const xiSet = new Set(best.xi);
  const bench = squad
    .filter((id) => !xiSet.has(id))
    .sort((a, b) => {
      const pa = positionOf.get(a) || 4;
      const pb = positionOf.get(b) || 4;
      if (pa === 1 && pb !== 1) return 1;
      if (pb === 1 && pa !== 1) return -1;
      return (projected.get(b) || 0) - (projected.get(a) || 0);
    });
  const captain = best.xi.reduce(
    (top, id) => ((projected.get(id) || 0) > (projected.get(top) || 0) ? id : top),
    best.xi[0]
  );
  return { xi: best.xi, bench, captain };
}

/** Bench auto-subs: a starter who played no minutes is replaced, keeping the XI legal. */
function applyAutosubs(
  xi: number[],
  bench: number[],
  positionOf: Map<number, number>,
  minutes: Map<number, GwStats>
): number[] {
  const played = (id: number) => (minutes.get(id)?.minutes || 0) > 0;
  let current = [...xi];
  for (const substitute of bench) {
    const blankStarters = current.filter((id) => !played(id));
    if (blankStarters.length === 0) break;
    const substitutePosition = positionOf.get(substitute) || 4;
    if (substitutePosition === 1) continue; // GK only swaps for GK, handled by the XI rule
    let swapped = false;
    for (const starter of blankStarters) {
      const candidate = current.map((id) => (id === starter ? substitute : id));
      const counts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
      for (const id of candidate) {
        const position = positionOf.get(id) || 4;
        counts[position] += 1;
      }
      if (isValidXi(counts, 11)) {
        current = candidate;
        swapped = true;
        break;
      }
    }
    if (swapped) continue;
  }
  return current;
}

/**
 * Points -> overall rank, read from the public Overall league (id 314).
 *
 * That league's standings are ordered by total points but every row on a page
 * carries the same (broken) `rank` field, so rank is taken from the row's
 * ordinal position: page p, row i -> (p-1)*50 + i + 1. Pages hold ties, so the
 * answer is a 50-wide range. Calibration: the entry endpoint reports 644 points
 * as rank 3,010,241 and this method puts 644 points at about 3,000,000.
 */
async function rankForTotal(total: number): Promise<{ ordinal: number; range: [number, number]; pageTotal: number } | null> {
  let low = 1;
  let high = 200000;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const payload = await getJson(`${BASE}/leagues-classic/314/standings/?page_standings=${mid}`);
    const results = payload.standings?.results || [];
    if (results.length === 0) {
      high = mid - 1;
      continue;
    }
    const firstTotal = Number(results[0].total);
    const lastTotal = Number(results[results.length - 1].total);
    if (firstTotal < total) {
      high = mid - 1;
    } else if (lastTotal > total) {
      low = mid + 1;
    } else {
      const index = results.findIndex((row: any) => Number(row.total) <= total);
      const offset = index < 0 ? 0 : index;
      return {
        ordinal: (mid - 1) * 50 + offset + 1,
        range: [(mid - 1) * 50 + 1, (mid - 1) * 50 + results.length],
        pageTotal: Number(results[0].total),
      };
    }
  }
  return null;
}

async function leagueMembers(leagueId: number): Promise<Array<{ entry: number; name: string; total: number }>> {
  const out: Array<{ entry: number; name: string; total: number }> = [];
  let page = 1;
  for (let guard = 0; guard < 20; guard += 1) {
    const payload = await getJson(`${BASE}/leagues-classic/${leagueId}/standings/?page_standings=${page}`);
    for (const row of payload.standings?.results || []) {
      out.push({
        entry: Number(row.entry),
        name: String(row.entry_name || row.player_name || ""),
        total: Number(row.total),
      });
    }
    if (!payload.standings?.has_next) break;
    page += 1;
  }
  return out;
}

interface SimulationResult {
  label: string;
  transfersPerGw: number;
  rows: Array<Record<string, any>>;
  transfers: Array<Record<string, any>>;
  cumulative: number;
  seasonTotal: number;
  finalSquad: number[];
}

function simulate(
  label: string,
  transfersPerGw: number,
  startSquad: number[],
  realByGw: Map<number, number>,
  firstGw: number,
  lastGw: number,
  players: Map<number, Player>,
  positionOf: Map<number, number>,
  teamOf: Map<number, number>,
  difficultyByTeamGw: Map<string, number>,
  gameweeks: LiveByGw,
  realTotalBefore: number
): SimulationResult {
  let squad = [...startSquad];
  const startCost = squad.reduce((sum, id) => sum + (players.get(id)?.cost || 0), 0);
  let bank = Math.max(0, BUDGET - startCost);
  const rows: Array<Record<string, any>> = [];
  const transfers: Array<Record<string, any>> = [];
  let cumulative = 0;

  for (let gw = firstGw; gw <= lastGw; gw += 1) {
    const projected = new Map<number, number>();
    for (const [id] of players) {
      projected.set(id, projection(gw, id, gameweeks, difficultyByTeamGw, teamOf).predicted);
    }

    for (let move = 0; move < transfersPerGw; move += 1) {
      const clubCount = new Map<number, number>();
      for (const id of squad) {
        const team = players.get(id)?.team || 0;
        clubCount.set(team, (clubCount.get(team) || 0) + 1);
      }
      let best: { sell: number; buy: number; gain: number } | null = null;
      for (const sell of squad) {
        const sellPlayer = players.get(sell);
        if (!sellPlayer) continue;
        for (const [buy, buyPlayer] of players) {
          if (squad.includes(buy)) continue;
          if (buyPlayer.position !== sellPlayer.position) continue;
          if (buyPlayer.cost > sellPlayer.cost + bank) continue;
          const clubs = clubCount.get(buyPlayer.team) || 0;
          if (buyPlayer.team !== sellPlayer.team && clubs >= MAX_PER_CLUB) continue;
          const gain = (projected.get(buy) || 0) - (projected.get(sell) || 0);
          if (!best || gain > best.gain) best = { sell, buy, gain };
        }
      }
      if (!best || best.gain <= 0.2) break;
      const sellPlayer = players.get(best.sell)!;
      const buyPlayer = players.get(best.buy)!;
      bank += sellPlayer.cost - buyPlayer.cost;
      squad = squad.map((id) => (id === best!.sell ? best!.buy : id));
      transfers.push({
        gw,
        out: sellPlayer.name,
        in: buyPlayer.name,
        cost: round(buyPlayer.cost / 10),
        gain: round(best.gain),
      });
    }

    const { xi, bench, captain } = pickXi(squad, positionOf, projected);
    const minutes = gameweeks.get(gw) || new Map<number, GwStats>();
    const finalXi = applyAutosubs(xi, bench, positionOf, minutes);
    let points = 0;
    for (const id of finalXi) points += minutes.get(id)?.points || 0;
    points += minutes.get(captain)?.points || 0;
    const benchPoints = bench.reduce((sum, id) => sum + (minutes.get(id)?.points || 0), 0);

    const real = realByGw.get(gw) || 0;
    cumulative += points;
    rows.push({
      gw,
      simulatedPoints: points,
      realPoints: real,
      diff: points - real,
      captain: players.get(captain)?.name,
      captainPoints: minutes.get(captain)?.points || 0,
      benchPoints,
      simulatedCumulative: cumulative,
    });
  }

  return {
    label,
    transfersPerGw,
    rows,
    transfers,
    cumulative,
    seasonTotal: realTotalBefore + cumulative,
    finalSquad: squad,
  };
}

async function main() {
  const entryId = Number(process.argv[2]) || 4107702;
  const firstGw = Number(process.argv[3]) || 4;
  const lastGw = Number(process.argv[4]) || 11;

  const bootstrap = await getJson(`${BASE}/bootstrap-static/`);
  const fixturesRaw = await getJson(`${BASE}/fixtures/`);
  const history = await getJson(`${BASE}/entry/${entryId}/history/`);

  const players = new Map<number, Player>();
  const teamOf = new Map<number, number>();
  const positionOf = new Map<number, number>();
  for (const element of bootstrap.elements || []) {
    const id = Number(element.id);
    players.set(id, {
      id,
      name: String(element.web_name),
      position: Number(element.element_type),
      team: Number(element.team),
      cost: Number(element.now_cost),
    });
    teamOf.set(id, Number(element.team));
    positionOf.set(id, Number(element.element_type));
  }

  const difficultyByTeamGw = new Map<string, number>();
  const fixtureCountByTeamGw = new Map<string, number>();
  for (const fixture of fixturesRaw) {
    const gw = Number(fixture.event);
    if (!Number.isFinite(gw)) continue;
    const keyH = `${fixture.team_h}-${gw}`;
    const keyA = `${fixture.team_a}-${gw}`;
    difficultyByTeamGw.set(keyH, (difficultyByTeamGw.get(keyH) || 0) + (Number(fixture.team_h_difficulty) || 3));
    difficultyByTeamGw.set(keyA, (difficultyByTeamGw.get(keyA) || 0) + (Number(fixture.team_a_difficulty) || 3));
    fixtureCountByTeamGw.set(keyH, (fixtureCountByTeamGw.get(keyH) || 0) + 1);
    fixtureCountByTeamGw.set(keyA, (fixtureCountByTeamGw.get(keyA) || 0) + 1);
  }
  for (const [key, total] of difficultyByTeamGw) {
    const count = fixtureCountByTeamGw.get(key) || 1;
    difficultyByTeamGw.set(key, total / count);
  }

  const gameweeks = await loadGameweeks(lastGw);

  const picksByGw = new Map<number, any>();
  for (let gw = firstGw; gw <= lastGw; gw += 1) {
    picksByGw.set(gw, await getJson(`${BASE}/entry/${entryId}/event/${gw}/picks/`));
  }
  const startSquad: number[] = (picksByGw.get(firstGw)?.picks || []).map((pick: any) => Number(pick.element));

  const realByGw = new Map<number, number>();
  let realTotalBefore = 0;
  let hits = 0;
  for (const row of history.current || []) {
    const gw = Number(row.event);
    const cost = Number(row.event_transfers_cost) || 0;
    if (gw < firstGw) realTotalBefore = Number(row.total_points) || 0;
    if (gw >= firstGw && gw <= lastGw) {
      realByGw.set(gw, (Number(row.points) || 0) - cost);
      hits += cost;
    }
  }
  const realCumulative = [...realByGw.values()].reduce((sum, value) => sum + value, 0);
  const realSeasonTotal = realTotalBefore + realCumulative;

  const variants = [
    simulate("model, 1 transfer per GW", 1, startSquad, realByGw, firstGw, lastGw, players, positionOf, teamOf, difficultyByTeamGw, gameweeks, realTotalBefore),
    simulate("model, no transfers (set and forget)", 0, startSquad, realByGw, firstGw, lastGw, players, positionOf, teamOf, difficultyByTeamGw, gameweeks, realTotalBefore),
    simulate("model, 2 transfers per GW", 2, startSquad, realByGw, firstGw, lastGw, players, positionOf, teamOf, difficultyByTeamGw, gameweeks, realTotalBefore),
  ];

  const leagues = [570, 137837, 549876, 870364];
  const leagueResults: Array<Record<string, any>> = [];
  for (const leagueId of leagues) {
    const members = await leagueMembers(leagueId);
    if (members.length === 0) continue;
    const sorted = [...members].sort((a, b) => b.total - a.total);
    const rankOf = (total: number) => 1 + members.filter((member) => member.entry !== entryId && member.total > total).length;
    leagueResults.push({
      leagueId,
      members: members.length,
      realRank: rankOf(realSeasonTotal),
      ranks: Object.fromEntries(variants.map((variant) => [variant.label, rankOf(variant.seasonTotal)])),
      leader: sorted[0],
      top3: sorted.slice(0, 3).map((member) => `${member.name} ${member.total}`),
    });
  }

  const totalsToRank = [realSeasonTotal, ...variants.map((variant) => variant.seasonTotal), 792, 733, 708, 689];
  const rankMap: Record<string, any> = {};
  for (const total of totalsToRank) {
    if (rankMap[String(total)]) continue;
    rankMap[String(total)] = await rankForTotal(total);
  }

  const output = {
    entryId,
    window: `${firstGw}-${lastGw}`,
    assumptions: [
      "starts from his real GW4 squad, so no squad-building bias",
      "no chips at all",
      "today's prices, so budget compliance is approximate",
      "bench auto-subs when a starter plays no minutes",
      "real points are net of hits; the simulated manager never takes a hit",
      "the projection is the app's simple points/form/fixture blend, which at GW4 has only three gameweeks of data",
    ],
    realTotalBefore,
    realCumulative,
    realSeasonTotal,
    hitsTaken: hits,
    variants: variants.map((variant) => ({
      label: variant.label,
      transfersPerGw: variant.transfersPerGw,
      cumulative: variant.cumulative,
      seasonTotal: variant.seasonTotal,
      gain: variant.seasonTotal - realSeasonTotal,
      rows: variant.rows,
      transfers: variant.transfers,
      finalSquad: variant.finalSquad.map((id) => players.get(id)?.name),
    })),
    leagues: leagueResults,
    rankMap,
  };

  console.log(JSON.stringify(output, null, 2));
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
