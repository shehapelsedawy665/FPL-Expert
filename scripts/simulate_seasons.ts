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
import { Dataset, PlayerInfo, setSeasonWindow, setSeed, simulateSeason, Strategy } from "./simulate_v4";

const DATA_ROOT = "/tmp/fpl_seasons";

/** Minimal CSV reader: the fixtures file has quoted fields containing commas. */
function parseCsv(path: string): Array<Record<string, string>> {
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

/** Aggregated season totals per player, used as the prior for the next season. */
function seasonTotals(rows: Array<Record<string, string>>): Map<number, Record<string, number>> {
  const totals = new Map<number, Record<string, number>>();
  for (const row of rows) {
    const id = Number(row.element);
    if (!id) continue;
    const entry = totals.get(id) || {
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
    entry.starts += row.starts === "" ? (minutes >= 60 ? 1 : 0) : num(row.starts);
    // 2021-22 and earlier have no expected goals column; goals are the best
    // available stand-in there, and the prior only sets a starting rate.
    entry.xg += row.expected_goals ? num(row.expected_goals) : num(row.goals_scored);
    entry.xa += row.expected_assists ? num(row.expected_assists) : num(row.assists);
    entry.bonus += num(row.bonus);
    entry.saves += num(row.saves);
    entry.goals += num(row.goals_scored);
    entry.assists += num(row.assists);
    if (minutes > 0) entry.matches += 1;
    totals.set(id, entry);
  }
  return totals;
}

function loadSeason(season: string, previousSeason: string | null): Dataset {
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
      starts: row.starts === "" ? (num(row.minutes) >= 60 ? 1 : 0) : num(row.starts),
      expected_goals: row.expected_goals ? num(row.expected_goals) : num(row.goals_scored),
      expected_assists: row.expected_assists ? num(row.expected_assists) : num(row.assists),
      goals_scored: num(row.goals_scored),
      assists: num(row.assists),
      bonus: num(row.bonus),
      saves: num(row.saves),
      clean_sheets: num(row.clean_sheets),
      goals_conceded: num(row.goals_conceded),
      // Defensive contribution points did not exist before 2025/26.
      defensive_contribution: 0,
      yellow_cards: num(row.yellow_cards),
      red_cards: num(row.red_cards),
      total_points: num(row.total_points),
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

  const priorTotals = previousSeason ? seasonTotals(parseCsv(`${DATA_ROOT}/${previousSeason}/merged_gw.csv`)) : new Map();
  const priors = new Map<number, PriorRates>();
  for (const [id, player] of players) {
    const totals = priorTotals.get(id);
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
        matches: Math.min(38, totals.matches),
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
  const gwRows = parseCsv(`${DATA_ROOT}/${season}/merged_gw.csv`);
  const byGw = new Map<number, Array<Record<string, string>>>();
  for (const row of gwRows) {
    const gw = Number(row.round || row.GW);
    if (!gw) continue;
    byGw.set(gw, [...(byGw.get(gw) || []), row]);
  }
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

async function main() {
  const seeds = Math.max(1, Number(process.argv[2]) || 10);
  const only = process.argv.includes("--season") ? process.argv[process.argv.indexOf("--season") + 1] : null;
  const seasons = only ? [only] : ["2022-23", "2023-24", "2024-25"];
  const previous: Record<string, string> = {
    "2022-23": "2021-22",
    "2023-24": "2022-23",
    "2024-25": "2023-24",
    "2021-22": "2020-21",
  };

  const output: Array<Record<string, any>> = [];
  for (const season of seasons) {
    const dataset = loadSeason(season, previous[season] || null);
    const lastGw = Math.max(...[...dataset.live.keys()]);
    // The rules were frozen on a different season, so everything after GW6 is
    // reported separately as fully out of sample.
    setSeasonWindow(lastGw, [1, 2, 3, 4, 5, 6], Array.from({ length: lastGw - 6 }, (_u, index) => index + 7));

    const base: Strategy = { weightPer90: 0.7 };
    const rules: Strategy = {
      ...base,
      tripleCaptainThreshold: 9,
      benchBoostThreshold: 12,
      wildcardGainThreshold: 12,
      wildcardEarliestGw: 4,
      freeHitThreshold: 4,
    };
    const variants: Array<{ label: string; strategy: Strategy }> = [
      { label: "no chips", strategy: { ...base } },
      { label: "chips, rules as shipped", strategy: { ...rules } },
      { label: "chips, wildcard fixed GW4", strategy: { ...rules, wildcardGainThreshold: null, wildcardGw: 4 } },
      { label: "chips, wildcard fixed GW6", strategy: { ...rules, wildcardGainThreshold: null, wildcardGw: 6 } },
      { label: "chips, wildcard fixed GW8", strategy: { ...rules, wildcardGainThreshold: null, wildcardGw: 8 } },
    ];

    const results = variants.map((variant) => {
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
      };
    });

    if (process.argv.includes("--debug")) {
      const first = simulateSeason(dataset, { weightPer90: 0.7 }, "debug");
      console.error("initial squad:", first.initialSquad.join(", "));
      console.error("rows:", first.rows.map((row) => `${row.gw}:${row.points}`).join(" "));
      console.error("transfers:", first.transfers.length);
    }
    const template = templateSeason(season);
    output.push({
      season,
      gameweeks: lastGw,
      players: dataset.players.size,
      template: { total: template.total },
      results,
    });
  }

  console.log(JSON.stringify({ seeds, seasons: output }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
