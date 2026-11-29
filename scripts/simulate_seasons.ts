/**
 * Out-of-sample test on completed seasons.
 *
 * The GW1-11 results in this repository come from the season we are also reading
 * to design the rules, so they cannot prove the rules generalize. This script
 * loads a completed Premier League season from the public FPL history dataset
 * (github.com/vaastav/Fantasy-Premier-League, MIT licence), freezes the rules
 * exactly as shipped, and runs the same manager simulation.
 *
 * Nothing is re-tuned on these seasons: the blend weight is 0.7, the triple
 * captain bar is 9 projected points, the bench boost bar 12, the wildcard needs a
 * 12-point rebuild gain and may not fire before GW4, and the free hit needs four
 * players without a fixture. The only thing that changes is the data.
 *
 * Benchmarks per season, both computed from the same file with no hindsight:
 *   - template: each gameweek it owns the fifteen most-selected players that
 *     make a legal squad, plays the best legal XI by ownership and captains the
 *     most-owned player. That is what an average-to-good manager's team looks like.
 *   - no chips: our own model, same seeds, with every chip switched off.
 *
 * Run: npx tsx scripts/simulate_seasons.ts [seeds]
 */

import * as fs from "node:fs";
import { bandPrior, PriorRates, seasonPrior } from "../services/xp_engine";
import {
  blendExpected,
  Dataset,
  PlayerInfo,
  setExpectedOverride,
  setSeasonWindow,
  shippedExpected,
  setSeed,
  simulateSeason,
  Strategy,
} from "./simulate_v4";

export const DATA_ROOT = "/tmp/fpl_seasons";

/**
 * The 2021-22 file predates the `starts` column, so a missing or empty value has
 * to fall back to "played at least an hour" instead of counting as zero starts:
 * zero starts drives the prior start share to its floor and hides every player
 * who has a Premier League history behind the new arrivals.
 */
function startedThatMatch(row: Record<string, string>, minutes: number): number {
  const raw = row.starts;
  return raw === undefined || raw === "" ? (minutes >= 60 ? 1 : 0) : num(raw);
}

/** Minimal CSV reader: the fixtures file has quoted fields containing commas. */
export function parseCsv(path: string): Array<Record<string, string>> {
  const text = fs.readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i];
    if (quoted) {
      if (character === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (character !== "\r") {
      field += character;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length === 0) return [];
  const header = rows[0];
  return rows.slice(1).map((cells) => {
    const record: Record<string, string> = {};
    header.forEach((name, index) => {
      record[name] = cells[index] ?? "";
    });
    return record;
  });
}

function num(value: string | undefined): number {
  if (value === undefined || value === "") return 0;
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Aggregated season totals per player, used as the prior for the next season.
 *
 * The dataset's element ids are per season, so a player has a different id each
 * year: the totals are keyed by FPL's permanent player code instead, which is
 * the only stable identifier across seasons.
 */
function seasonTotals(
  rows: Array<Record<string, string>>,
  codeById: Map<number, string>
): Map<string, Record<string, number>> {
  const totals = new Map<string, Record<string, number>>();
  for (const row of rows) {
    const id = Number(row.element);
    if (!id) continue;
    const code = codeById.get(id);
    if (!code) continue;
    const entry = totals.get(code) || {
      minutes: 0,
      starts: 0,
      xg: 0,
      xa: 0,
      bonus: 0,
      saves: 0,
      goals: 0,
      assists: 0,
      matches: 0,
    };
    const minutes = num(row.minutes);
    entry.minutes += minutes;
    entry.starts += startedThatMatch(row, minutes);
    // 2021-22 and earlier have no expected goals column; goals are the best
    // available stand-in there, and the prior only sets a starting rate.
    entry.xg += row.expected_goals ? num(row.expected_goals) : num(row.goals_scored);
    entry.xa += row.expected_assists ? num(row.expected_assists) : num(row.assists);
    entry.bonus += num(row.bonus);
    entry.saves += num(row.saves);
    entry.goals += num(row.goals_scored);
    entry.assists += num(row.assists);
    if (minutes > 0) entry.matches += 1;
    totals.set(code, entry);
  }
  return totals;
}

/** players_raw id -> permanent player code, for one season. */
function codesById(season: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const row of parseCsv(`${DATA_ROOT}/${season}/players_raw.csv`)) {
    const id = Number(row.id);
    const code = row.code;
    if (id && code) map.set(id, code);
  }
  return map;
}

export function loadSeason(season: string, previousSeason: string | null): Dataset {
  const playersRaw = parseCsv(`${DATA_ROOT}/${season}/players_raw.csv`);
  const gwRows = parseCsv(`${DATA_ROOT}/${season}/merged_gw.csv`);
  const fixturesRaw = parseCsv(`${DATA_ROOT}/${season}/fixtures.csv`);

  const players = new Map<number, PlayerInfo>();
  for (const row of playersRaw) {
    const id = Number(row.id);
    if (!id) continue;
    players.set(id, {
      name: row.web_name || `Player ${id}`,
      position: Number(row.element_type) || 3,
      team: Number(row.team) || 0,
      // The opening price, so the squad builder spends the money a manager had in GW1.
      price: Number(row.now_cost) || 45,
    });
  }

  // Opening price and name come from the first gameweek rows, which is what a
  // manager actually saw, and the history rows are reshaped into the simulator's
  // match sample fields.
  const history = new Map<number, Array<Record<string, any>>>();
  const live = new Map<number, Map<number, { points: number; minutes: number }>>();
  const openingPrice = new Map<number, number>();
  for (const row of gwRows) {
    const id = Number(row.element);
    const gw = Number(row.round || row.GW);
    if (!id || !gw) continue;
    const sample = {
      round: gw,
      minutes: num(row.minutes),
      starts: startedThatMatch(row, num(row.minutes)),
      expected_goals: row.expected_goals ? num(row.expected_goals) : num(row.goals_scored),
      expected_assists: row.expected_assists ? num(row.expected_assists) : num(row.assists),
      goals_scored: num(row.goals_scored),
      assists: num(row.assists),
      bonus: num(row.bonus),
      saves: num(row.saves),
      clean_sheets: num(row.clean_sheets),
      goals_conceded: num(row.goals_conceded),
      // Defensive contribution points did not exist before 2025/26, so older
      // seasons carry zeros here. That is a fact about the data, not a fill.
      defensive_contribution: num(row.defensive_contribution),
      clearances_blocks_interceptions: num(row.clearances_blocks_interceptions),
      recoveries: num(row.recoveries),
      tackles: num(row.tackles),
      yellow_cards: num(row.yellow_cards),
      red_cards: num(row.red_cards),
      total_points: num(row.total_points),
      // Crowd and FPL-signal columns. They are lagged like everything else: a
      // gameweek's own values are never read by the model that predicts it.
      xP: num(row.xP),
      ict_index: num(row.ict_index),
      threat: num(row.threat),
      creativity: num(row.creativity),
      influence: num(row.influence),
      bps: num(row.bps),
      expected_goals_conceded: num(row.expected_goals_conceded),
      selected: num(row.selected),
      value: num(row.value),
      transfers_balance: num(row.transfers_balance),
    };
    history.set(id, [...(history.get(id) || []), sample]);
    if (!live.has(gw)) live.set(gw, new Map());
    live.get(gw)!.set(id, { points: num(row.total_points), minutes: num(row.minutes) });
    // Price at the player's first appearance, which is what a manager could
    // actually pay; the raw file's now_cost is the end-of-season price.
    if (!openingPrice.has(id) && row.value) openingPrice.set(id, num(row.value));
  }
  for (const [id, price] of openingPrice) {
    const player = players.get(id);
    if (player && price > 0) player.price = Math.round(price);
  }

  const priorTotals = previousSeason
    ? seasonTotals(parseCsv(`${DATA_ROOT}/${previousSeason}/merged_gw.csv`), codesById(previousSeason))
    : new Map<string, Record<string, number>>();
  const currentCodes = codesById(season);
  const priors = new Map<number, PriorRates>();
  for (const [id, player] of players) {
    const totals = priorTotals.get(currentCodes.get(id) || "");
    if (!totals || totals.minutes < 90) {
      priors.set(id, bandPrior(player.position, player.price));
      continue;
    }
    priors.set(
      id,
      seasonPrior(player.position, player.price, {
        minutes: totals.minutes,
        xg: totals.xg,
        xa: totals.xa,
        bonus: totals.bonus,
        saves: totals.saves,
        starts: totals.starts,
        dc: 0,
        // Same convention as the live cache the 2026 numbers used: nineties
        // played, so the prior is directly comparable across seasons.
        matches: Math.min(38, Math.round(totals.minutes / 90)),
      })
    );
  }

  // A player who never took the pitch all season was not pickable in practice:
  // the raw file keeps departed and loaned players, and the squad builder would
  // otherwise buy a name that cannot score.
  for (const [id, player] of [...players]) {
    const rows = history.get(id) || [];
    const minutes = rows.reduce((sum, row) => sum + (Number(row.minutes) || 0), 0);
    if (minutes === 0) {
      players.delete(id);
      history.delete(id);
      priors.delete(id);
    }
  }

  // Only players who were in the game at GW1 could be bought on the opening
  // deadline. The file keeps January arrivals and their first-appearance price,
  // which would otherwise make a mid-season signing look available in August.
  for (const [id, player] of [...players]) {
    const rows = history.get(id) || [];
    if (!rows.some((row) => Number(row.round) === 1)) {
      players.delete(id);
      history.delete(id);
      priors.delete(id);
    }
  }

  const fixturesByTeamGw = new Map<string, Array<{ opponent: number; is_home: boolean; difficulty: number }>>();
  for (const fixture of fixturesRaw) {
    const gw = Number(fixture.event);
    if (!gw) continue;
    const home = Number(fixture.team_h);
    const away = Number(fixture.team_a);
    fixturesByTeamGw.set(`${home}-${gw}`, [
      ...(fixturesByTeamGw.get(`${home}-${gw}`) || []),
      { opponent: away, is_home: true, difficulty: Number(fixture.team_h_difficulty) || 3 },
    ]);
    fixturesByTeamGw.set(`${away}-${gw}`, [
      ...(fixturesByTeamGw.get(`${away}-${gw}`) || []),
      { opponent: home, is_home: false, difficulty: Number(fixture.team_a_difficulty) || 3 },
    ]);
  }

  return { players, history, priors, fixturesByTeamGw, live };
}

/**
 * Template manager: owns the fifteen most-selected players that make a legal
 * squad, plays the best legal XI by ownership, captains the most-owned starter.
 * It never transfers and never uses a chip, which is roughly the average
 * manager's behaviour and needs no hindsight.
 */
function templateSeason(season: string): { total: number; rows: Array<{ gw: number; points: number }> } {
  return templateFromRows(parseCsv(`${DATA_ROOT}/${season}/merged_gw.csv`));
}

/**
 * The template benchmark, separated from the file read so a test can hand it
 * rewritten rows and prove which columns it is allowed to look at.
 */
/**
 * merged_gw carries one row per player per fixture, so a double gameweek gives
 * the same player two rows in one round. Sum them before scoring anything, or
 * the same points are counted twice and the benchmark silently inflates.
 */
function aggregateByElement(rows: Array<Record<string, string>>): Array<Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  for (const row of rows) {
    const key = String(row.element);
    const existing = out.get(key);
    if (!existing) {
      out.set(key, { ...row });
      continue;
    }
    existing.total_points = String(num(existing.total_points) + num(row.total_points));
  }
  return [...out.values()];
}

export function templateFromRows(
  gwRows: Array<Record<string, string>>
): { total: number; rows: Array<{ gw: number; points: number }> } {
  const byGw = new Map<number, Array<Record<string, string>>>();
  for (const row of gwRows) {
    const gw = Number(row.round || row.GW);
    if (!gw) continue;
    byGw.set(gw, [...(byGw.get(gw) || []), row]);
  }
  for (const [gw, rows] of byGw) byGw.set(gw, aggregateByElement(rows));
  const gameweeks = [...byGw.keys()].sort((a, b) => a - b);
  const rows: Array<{ gw: number; points: number }> = [];
  let total = 0;
  for (const gw of gameweeks) {
    const rowsThisGw = byGw.get(gw)!;
    const ranked = [...rowsThisGw].sort((a, b) => num(b.selected) - num(a.selected));
    const positionOf = (row: Record<string, string>): number => {
      const position = String(row.position || "");
      if (position === "GK" || position === "GKP") return 1;
      if (position === "DEF") return 2;
      if (position === "MID") return 3;
      return 4;
    };
    // The fifteen most-owned players that make a legal squad.
    const shape: Record<number, number> = { 1: 2, 2: 5, 3: 5, 4: 3 };
    const squad: Array<Record<string, string>> = [];
    const counts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
    for (const row of ranked) {
      const position = positionOf(row);
      if (counts[position] >= shape[position]) continue;
      squad.push(row);
      counts[position] += 1;
      if (squad.length === 15) break;
    }
    // Best legal XI by ownership.
    const byPosition: Record<number, Array<Record<string, string>>> = { 1: [], 2: [], 3: [], 4: [] };
    for (const row of squad) byPosition[positionOf(row)].push(row);
    let best: { xi: Array<Record<string, string>>; weight: number } = { xi: [], weight: -1 };
    for (let def = 3; def <= 5; def += 1) {
      for (let mid = 2; mid <= 5; mid += 1) {
        for (let fwd = 1; fwd <= 3; fwd += 1) {
          if (1 + def + mid + fwd !== 11) continue;
          if (byPosition[2].length < def || byPosition[3].length < mid || byPosition[4].length < fwd) continue;
          const xi = [byPosition[1][0], ...byPosition[2].slice(0, def), ...byPosition[3].slice(0, mid), ...byPosition[4].slice(0, fwd)];
          const weight = xi.reduce((sum, row) => sum + num(row.selected), 0);
          if (weight > best.weight) best = { xi, weight };
        }
      }
    }
    const captain = best.xi.reduce((top, row) => (num(row.selected) > num(top.selected) ? row : top), best.xi[0]);
    const points = best.xi.reduce((sum, row) => sum + num(row.total_points), 0) + num(captain?.total_points);
    total += points;
    rows.push({ gw, points });
  }
  return { total, rows };
}

/**
 * The same ownership template, but managed like a real team instead of a
 * hindsight machine: it starts from the most-owned legal fifteen at the opening
 * gameweek, obeys the 100.0m budget and the three-per-club rule, and makes at
 * most one free transfer per gameweek towards whoever the crowd owns that week.
 * The per-gameweek template above re-picks all fifteen for free every week, so
 * its total overstates what a real rival scores.
 */
export function fairTemplate(season: string): { total: number; transfers: number } {
  const gwRows = parseCsv(`${DATA_ROOT}/${season}/merged_gw.csv`);
  const byGw = new Map<number, Array<Record<string, string>>>();
  for (const row of gwRows) {
    const gw = Number(row.round || row.GW);
    if (!gw) continue;
    byGw.set(gw, [...(byGw.get(gw) || []), row]);
  }
  for (const [gw, rows] of byGw) byGw.set(gw, aggregateByElement(rows));
  const gameweeks = [...byGw.keys()].sort((a, b) => a - b);
  const positionOf = (row: Record<string, string>): number => {
    const position = String(row.position || "");
    if (position === "GK" || position === "GKP") return 1;
    if (position === "DEF") return 2;
    if (position === "MID") return 3;
    return 4;
  };
  const shape: Record<number, number> = { 1: 2, 2: 5, 3: 5, 4: 3 };
  const ownership = (row: Record<string, string>) => num(row.selected);
  const price = (row: Record<string, string>) => {
    const value = num(row.value);
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  const clubOf = (row: Record<string, string>) => String(row.team);
  const BUDGET_FAIR = 1000;

  const targetSquad = (rows: Array<Record<string, string>>): Array<Record<string, string>> => {
    const ranked = [...rows].sort((a, b) => ownership(b) - ownership(a));
    const squad: Array<Record<string, string>> = [];
    const counts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
    const clubs = new Map<string, number>();
    let spend = 0;
    for (const pass of [0, 1]) {
      for (const row of ranked) {
        if (squad.length === 15) break;
        const position = positionOf(row);
        if (counts[position] >= shape[position]) continue;
        if (squad.some((picked) => String(picked.element) === String(row.element))) continue;
        if (pass === 0 && spend + price(row) > BUDGET_FAIR) continue;
        if ((clubs.get(clubOf(row)) || 0) >= 3) continue;
        squad.push(row);
        counts[position] += 1;
        clubs.set(clubOf(row), (clubs.get(clubOf(row)) || 0) + 1);
        spend += price(row);
      }
    }
    return squad;
  };

  const xiOf = (squad: Array<Record<string, string>>): Array<Record<string, string>> => {
    const byPosition: Record<number, Array<Record<string, string>>> = { 1: [], 2: [], 3: [], 4: [] };
    for (const row of [...squad].sort((a, b) => ownership(b) - ownership(a))) byPosition[positionOf(row)].push(row);
    if (byPosition[1].length === 0 || byPosition[2].length < 3 || byPosition[3].length < 2 || byPosition[4].length < 1) {
      return [...squad].sort((a, b) => ownership(b) - ownership(a)).slice(0, 11);
    }
    let best: { xi: Array<Record<string, string>>; weight: number } = { xi: [], weight: -1 };
    for (let def = 3; def <= 5; def += 1) {
      for (let mid = 2; mid <= 5; mid += 1) {
        for (let fwd = 1; fwd <= 3; fwd += 1) {
          if (1 + def + mid + fwd !== 11) continue;
          if (byPosition[2].length < def || byPosition[3].length < mid || byPosition[4].length < fwd) continue;
          const xi = [byPosition[1][0], ...byPosition[2].slice(0, def), ...byPosition[3].slice(0, mid), ...byPosition[4].slice(0, fwd)];
          const weight = xi.reduce((sum, row) => sum + ownership(row), 0);
          if (weight > best.weight) best = { xi, weight };
        }
      }
    }
    return best.xi;
  };

  // The squad is carried as player ids; each gameweek's points come from that
  // gameweek's own rows, so a player's score is never reused from another week.
  let squad = targetSquad(byGw.get(gameweeks[0]) || []).map((row) => String(row.element));
  let total = 0;
  let transfers = 0;
  for (const gw of gameweeks) {
    const rows = byGw.get(gw) || [];
    const byElement = new Map(rows.map((row) => [String(row.element), row]));
    const target = targetSquad(rows).map((row) => String(row.element));
    if (gw !== gameweeks[0]) {
      const owned = new Set(squad);
      let best: { sell: string; buy: string; gain: number } | null = null;
      for (const buyId of target) {
        if (owned.has(buyId)) continue;
        const buy = byElement.get(buyId);
        if (!buy) continue;
        const position = positionOf(buy);
        const sellId = squad
          .filter((id) => {
            const row = byElement.get(id);
            return row ? positionOf(row) === position : false;
          })
          .sort((a, b) => ownership(byElement.get(a)!) - ownership(byElement.get(b)!))[0];
        if (!sellId) continue;
        const sell = byElement.get(sellId)!;
        const spend = squad.reduce((sum, id) => sum + price(byElement.get(id) || buy), 0) - price(sell) + price(buy);
        if (spend > BUDGET_FAIR) continue;
        const club = clubOf(buy);
        if (squad.filter((id) => id !== sellId && clubOf(byElement.get(id) || buy) === club).length >= 3) continue;
        const gain = ownership(buy) - ownership(sell);
        if (gain > 0 && (!best || gain > best.gain)) best = { sell: sellId, buy: buyId, gain };
      }
      if (best) {
        squad = squad.map((id) => (id === best!.sell ? best!.buy : id));
        transfers += 1;
      }
    }
    const squadRows = squad.map((id) => byElement.get(id)).filter(Boolean) as Array<Record<string, string>>;
    if (squadRows.length < 15) continue;
    const xi = xiOf(squadRows);
    const captain = xi.reduce((top, row) => (ownership(row) > ownership(top) ? row : top), xi[0]);
    const gwPoints = xi.reduce((sum, row) => sum + num(row.total_points), 0) + num(captain?.total_points);
    if (process.env.FAIR_DEBUG) console.error(gw, "xi", xi.length, "pts", gwPoints, "transfers", transfers);
    total += gwPoints;
  }
  return { total, transfers };
}

/** Where the points went: our eleven and captain against the best legal
 * eleven and best captain inside the very same fifteen, with hindsight. */
function decompositionOf(rows: Array<Record<string, any>>) {
  const sum = (pick: (row: Record<string, any>) => number) => rows.reduce((total, row) => total + pick(row), 0);
  const xi = sum((row) => row.xiPoints || 0);
  const captain = sum((row) => row.captainPoints || 0);
  const oracleXi = sum((row) => row.oracleXiPoints || 0);
  const oracleCaptain = sum((row) => row.oracleCaptainPoints || 0);
  const bench = sum((row) => row.benchPoints || 0);
  const captainHits = rows.filter((row) => (row.captainPoints || 0) === (row.bestInSquad || 0)).length;
  return {
    gameweeks: rows.length,
    xiPoints: Math.round(xi),
    captainPoints: Math.round(captain),
    benchPoints: Math.round(bench),
    oracleXiPoints: Math.round(oracleXi),
    oracleCaptainPoints: Math.round(oracleCaptain),
    xiLoss: Math.round(oracleXi - xi),
    captainLoss: Math.round(oracleCaptain - captain),
    captainHits,
  };
}

async function main() {
  const seeds = Math.max(1, Number(process.argv[2]) || 10);
  const only = process.argv.includes("--season") ? process.argv[process.argv.indexOf("--season") + 1] : null;
  const seasons = only ? [only] : ["2022-23", "2023-24", "2024-25"];
  const previous: Record<string, string> = {
    "2022-23": "2021-22",
    "2023-24": "2022-23",
    "2024-25": "2023-24",
    "2025-26": "2024-25",
    "2021-22": "2020-21",
  };

  if (process.argv.includes("--pool")) {
    // Diagnostic: what the squad builder actually sees at GW1, so a bad opening
    // squad can be traced to a specific rate instead of guessed at.
    const dataset = loadSeason(seasons[0], previous[seasons[0]] || null);
    const lastGw = Math.max(...[...dataset.live.keys()]);
    setSeasonWindow(lastGw, [1, 2, 3, 4, 5, 6], Array.from({ length: lastGw - 6 }, (_u, index) => index + 7));
    const expected = blendExpected(dataset, 1, 0.7, false, 1);
    const ranked = [...dataset.players.entries()]
      .map(([id, player]) => ({ id, ...player, expected: expected.get(id) || 0, prior: dataset.priors.get(id) }))
      .sort((a, b) => b.expected - a.expected)
      .slice(0, 25);
    for (const entry of ranked) {
      console.error(
        `${entry.expected.toFixed(2)}  ${entry.name}  pos ${entry.position}  ${(entry.price / 10).toFixed(1)}m  start ${entry.prior?.startShare?.toFixed(2)}  xg90 ${entry.prior?.xg90?.toFixed(2)}  xa90 ${entry.prior?.xa90?.toFixed(2)}`
      );
    }
    const byPosition = new Map<number, number[]>();
    for (const [id, player] of dataset.players) {
      const value = expected.get(id) || 0;
      byPosition.set(player.position, [...(byPosition.get(player.position) || []), value]);
    }
    for (const [id, player] of dataset.players) {
      if (!/^(Kane|Salah|Son|De Bruyne|Alexander-Arnold|Haaland|Darwin)$/.test(player.name)) continue;
      const prior = dataset.priors.get(id);
      console.error(
        `named ${player.name} pos ${player.position} ${(player.price / 10).toFixed(1)}m expected ${(expected.get(id) || 0).toFixed(2)} start ${prior?.startShare?.toFixed(2)} xg90 ${prior?.xg90?.toFixed(2)} xa90 ${prior?.xa90?.toFixed(2)} bonus90 ${prior?.bonus90?.toFixed(2)}`
      );
    }
    for (const [position, values] of [...byPosition.entries()].sort()) {
      const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
      console.error(`pos ${position}: n ${values.length} mean ${mean.toFixed(2)} max ${Math.max(...values).toFixed(2)}`);
    }
    return;
  }

  if (process.argv.includes("--leakcheck")) {
    // Same point-in-time check as the live run, repeated on each completed
    // season: the projection used before gameweek g must be identical whether or
    // not the results of g and later are in the data. A positive control reads
    // the future on purpose to prove the comparison can see a leak.
    const perSeason: Array<Record<string, any>> = [];
    for (const season of seasons) {
      const dataset = loadSeason(season, previous[season] || null);
      const lastGw = Math.max(...[...dataset.live.keys()]);
      setSeasonWindow(lastGw, [1, 2, 3, 4, 5, 6], Array.from({ length: lastGw - 6 }, (_u, index) => index + 7));
      const truncate = (cutoff: number): Dataset => {
        const history = new Map<number, Array<Record<string, any>>>();
        for (const [id, rows] of dataset.history) {
          history.set(
            id,
            rows.filter((row) => Number(row.round) > 0 && Number(row.round) < cutoff)
          );
        }
        return {
          players: dataset.players,
          priors: dataset.priors,
          fixturesByTeamGw: dataset.fixturesByTeamGw,
          live: dataset.live,
          history,
        };
      };
      const checks: Array<Record<string, any>> = [];
      for (let gw = 1; gw <= lastGw; gw += 1) {
        const shipped = blendExpected(dataset, gw, 0.7, false);
        const pointInTime = blendExpected(truncate(gw), gw, 0.7, false);
        let maxDiff = 0;
        for (const [id, value] of shipped) {
          maxDiff = Math.max(maxDiff, Math.abs(value - (pointInTime.get(id) ?? 0)));
        }
        checks.push({ gw, maxDifference: Math.round(maxDiff * 1e6) / 1e6, identical: maxDiff < 1e-9 });
      }
      const leaked = blendExpected(dataset, 8, 0.7, false, 12);
      const honest = blendExpected(dataset, 8, 0.7, false, 8);
      let controlDiff = 0;
      for (const [id, value] of leaked) controlDiff = Math.max(controlDiff, Math.abs(value - (honest.get(id) ?? 0)));
      perSeason.push({
        season,
        gameweeks: checks.length,
        worstDifference: Math.max(...checks.map((check) => check.maxDifference)),
        allIdentical: checks.every((check) => check.identical),
        positiveControlMaxDifference: Math.round(controlDiff * 1e6) / 1e6,
      });
    }
    console.log(JSON.stringify({ mode: "leakcheck", seasons: perSeason }, null, 2));
    return;
  }

  const output: Array<Record<string, any>> = [];
  for (const season of seasons) {
    const dataset = loadSeason(season, previous[season] || null);
    const lastGw = Math.max(...[...dataset.live.keys()]);
    // The rules were frozen on a different season, so everything after GW6 is
    // reported separately as fully out of sample.
    setSeasonWindow(lastGw, [1, 2, 3, 4, 5, 6], Array.from({ length: lastGw - 6 }, (_u, index) => index + 7));

    // Optional: replace the projection with a fitted feature model, trained on
    // seasons other than this one. Imported lazily because the study module
    // imports this one.
    const modelPath = process.argv.includes("--features")
      ? process.argv[process.argv.indexOf("--features") + 1]
      : null;
    if (modelPath) {
      const saved = JSON.parse(fs.readFileSync(modelPath, "utf8"));
      const { expectedFromModel, teamFormOf } = await import("./feature_study");
      const models = new Map<number, any>();
      for (const [position, model] of Object.entries(saved.models)) models.set(Number(position), model);
      const form = teamFormOf(season);
      const blend = process.argv.includes("--blend")
        ? Math.max(0, Math.min(1, Number(process.argv[process.argv.indexOf("--blend") + 1])))
        : 1;
      setExpectedOverride((current, gw) => {
        const model = expectedFromModel(current, gw, models, form, (datasetForGw, targetGw) => shippedExpected(datasetForGw, targetGw, 0.7));
        if (blend >= 1) return model;
        const shipped = shippedExpected(current, gw, 0.7);
        const mixed = new Map<number, number>();
        for (const [id, value] of model) mixed.set(id, blend * value + (1 - blend) * (shipped.get(id) || 0));
        return mixed;
      });
    }

    // Optional: two-stage projection (start probability x points given start),
    // fitted on seasons other than this one, saved by scripts/minutes_model.ts.
    const minutesPath = process.argv.includes("--minutes")
      ? process.argv[process.argv.indexOf("--minutes") + 1]
      : null;
    if (minutesPath) {
      const saved = JSON.parse(fs.readFileSync(minutesPath, "utf8"));
      const { expectedFromTwoStage, teamFormOf } = await import("./feature_study");
      const twoStageModels = new Map<number, any>();
      for (const [position, model] of Object.entries(saved.models)) twoStageModels.set(Number(position), model);
      const minutesForm = teamFormOf(season);
      setExpectedOverride((current, gw) =>
        expectedFromTwoStage(current, gw, twoStageModels, minutesForm, (datasetForGw, targetGw) =>
          shippedExpected(datasetForGw, targetGw, 0.7)
        )
      );
    }

    const base: Strategy = { weightPer90: 0.7, minPriorStartShare: 0.2 };
    const rules: Strategy = {
      ...base,
      tripleCaptainThreshold: 9,
      benchBoostThreshold: 12,
      wildcardGainThreshold: 12,
      wildcardEarliestGw: 4,
      freeHitThreshold: 4,
      repairThreshold: null,
      captainRequireLastMinutes: null,
      captainCeilingWeight: 0,
      transferGainThreshold: 0.5,
    };
    // Reactive chip thresholds can be overridden from the command line so a grid
    // can be swept without editing the file. Every one of them is a gain the
    // squad itself produces at that gameweek, never a calendar date.
    const argValue = (flag: string): number | null => {
      if (!process.argv.includes(flag)) return null;
      const value = Number(process.argv[process.argv.indexOf(flag) + 1]);
      return Number.isFinite(value) ? value : null;
    };
    for (const [flag, key] of [
      ["--tc", "tripleCaptainThreshold"],
      ["--bb", "benchBoostThreshold"],
      ["--wc", "wildcardGainThreshold"],
      ["--wc-from", "wildcardEarliestGw"],
      ["--fh", "freeHitThreshold"],
      ["--chip-from", "chipEarliestGw"],
      ["--max-ft", "maxFreeTransfers"],
      ["--hit", "hitThreshold"],
      ["--transfers", "maxTransfersPerGw"],
      ["--repair", "repairThreshold"],
      ["--captain-minutes", "captainRequireLastMinutes"],
      ["--captain-ceiling", "captainCeilingWeight"],
      ["--gain", "transferGainThreshold"],
      ["--wc-pct", "wildcardPercentile"],
      ["--wc-min", "wildcardMinGain"],
      ["--calibrate", "positionCalibration"],
      ["--planner", "plannerHorizon"],
    ] as Array<[string, keyof Strategy]>) {
      const value = argValue(flag);
      if (value !== null) (rules as any)[key] = value;
    }
    if (process.argv.includes("--reactive")) {
      // Reactive only: no chip may be pinned to a gameweek, and the wildcard may
      // not fire in the opening gameweek when nothing has been learned yet.
      rules.wildcardGw = null;
      if (argValue("--wc-from") === null) rules.wildcardEarliestGw = 2;
    }

    const variants: Array<{ label: string; strategy: Strategy }> = [
      { label: "no chips", strategy: { ...base } },
      { label: "chips, rules as shipped", strategy: { ...rules } },
      { label: "chips, wildcard fixed GW4", strategy: { ...rules, wildcardGainThreshold: null, wildcardGw: 4 } },
      { label: "chips, wildcard fixed GW6", strategy: { ...rules, wildcardGainThreshold: null, wildcardGw: 6 } },
      { label: "chips, wildcard fixed GW8", strategy: { ...rules, wildcardGainThreshold: null, wildcardGw: 8 } },
      { label: "chips, wildcard fixed GW10", strategy: { ...rules, wildcardGainThreshold: null, wildcardGw: 10 } },
      { label: "chips, wildcard fixed GW12", strategy: { ...rules, wildcardGainThreshold: null, wildcardGw: 12 } },
    ];

    // Variants can be run in separate processes (one per core) so a season
    // finishes inside a short-lived shell; --variant selects one by label.
    const onlyVariant = process.argv.includes("--variant")
      ? process.argv[process.argv.indexOf("--variant") + 1]
      : null;
    const selected = onlyVariant
      ? variants.filter((variant) => variant.label.includes(onlyVariant))
      : variants;
    const results = selected.map((variant) => {
      const runs = Array.from({ length: seeds }, (_unused, index) => {
        setSeed(index + 1);
        return simulateSeason(dataset, variant.strategy, variant.label);
      });
      const totals = runs.map((run) => run.total);
      const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
      return {
        label: variant.label,
        total: Math.round(mean(totals) * 10) / 10,
        totalMin: Math.min(...totals),
        totalMax: Math.max(...totals),
        firstSix: Math.round(mean(runs.map((run) => run.trainPoints)) * 10) / 10,
        rest: Math.round(mean(runs.map((run) => run.holdoutPoints)) * 10) / 10,
        chips: runs[0].chipsUsed.map((chip) => `${chip.chip}@${chip.gw}`),
        transfers: Math.round(mean(runs.map((run) => run.transfers.length)) * 10) / 10,
        hits: Math.round(mean(runs.map((run) => run.transfers.filter((transfer) => transfer.hit).length)) * 10) / 10,
        oracle: Math.round(mean(runs.map((run) => run.oracleTotal))),
        openingSpend: Math.round(runs[0].initialSquad.reduce((sum, name) => {
          const match = /\(([\d.]+)m\)$/.exec(name);
          return sum + (match ? parseFloat(match[1]) : 0);
        }, 0) * 10) / 10,
        openingSquad: runs[0].initialSquad,
        decomposition: decompositionOf(runs[0].rows),
      };
    });

    const template = templateSeason(season);
    const fair = fairTemplate(season);
    output.push({
      season,
      gameweeks: lastGw,
      players: dataset.players.size,
      template: { total: template.total, fairTotal: fair.total, fairTransfers: fair.transfers },
      results,
    });
  }

  console.log(JSON.stringify({ seeds, seasons: output }, null, 2));
}

// Only run when this file is the entry point: the test suite imports
// templateFromRows from here, and an unguarded main would start a whole season
// simulation during the import and look like a hung test runner.
if (process.argv[1] && process.argv[1].endsWith("simulate_seasons.ts")) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
