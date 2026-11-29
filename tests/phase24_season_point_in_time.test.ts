import { describe, expect, it } from "vitest";
import { bandPrior } from "../services/xp_engine";
import { Dataset, setSeasonWindow, setSeed, simulateSeason, Strategy } from "../scripts/simulate_v4";

/**
 * The season harness must decide gameweek g from data before g only. This test
 * builds a small season, runs the manager, then rewrites the results of the
 * gameweek being decided and every later gameweek and checks that the squad, the
 * transfers, the chips and the captain for the earlier gameweeks do not move.
 * A positive control rewrites an earlier gameweek and shows the same comparison
 * can detect a change, so a pass here is not vacuous.
 */

const TEAMS = [1, 2, 3, 4, 5];
const GWS = 8;
const TRAIN = [1, 2, 3, 4];
const HOLDOUT = [5, 6, 7, 8];

function row(round: number, goals: number, assists: number) {
  return {
    round,
    minutes: 90,
    starts: 1,
    expected_goals: goals,
    expected_assists: assists,
    goals_scored: goals,
    assists,
    bonus: 0,
    saves: 0,
    clean_sheets: 0,
    goals_conceded: 0,
    defensive_contribution: 0,
    yellow_cards: 0,
    red_cards: 0,
    total_points: Math.round(goals * 4 + assists * 3),
  };
}

function buildDataset(): Dataset {
  const players = new Map<number, { name: string; position: number; team: number; price: number }>();
  const priors = new Map<number, any>();
  const history = new Map<number, Array<Record<string, any>>>();
  const live = new Map<number, Map<number, { points: number; minutes: number }>>();
  let id = 1;
  for (const position of [1, 2, 3, 4]) {
    for (let index = 0; index < 12; index += 1) {
      const price = position === 1 ? 45 : position === 2 ? 45 + index : 50 + index * 5;
      const team = TEAMS[index % TEAMS.length];
      players.set(id, { name: `P${id}`, position, team, price });
      priors.set(id, bandPrior(position, price));
      const rows: Array<Record<string, any>> = [];
      for (let gw = 1; gw <= GWS; gw += 1) {
        // A stable but player-specific scoring pattern, so the manager has a
        // reason to prefer some players over others.
        const goals = ((id + gw) % 3 === 0 ? 1 : 0);
        const assists = ((id + gw) % 5 === 0 ? 1 : 0);
        rows.push(row(gw, goals, assists));
      }
      history.set(id, rows);
      id += 1;
    }
  }
  for (let gw = 1; gw <= GWS; gw += 1) {
    live.set(gw, new Map());
    for (const [playerId, rows] of history) {
      const match = rows[gw - 1];
      live.get(gw)!.set(playerId, { points: match.total_points, minutes: match.minutes });
    }
  }
  const fixturesByTeamGw = new Map<string, Array<{ opponent: number; is_home: boolean; difficulty: number }>>();
  for (let gw = 1; gw <= GWS; gw += 1) {
    for (const team of TEAMS) {
      fixturesByTeamGw.set(`${team}-${gw}`, [{ opponent: team === 1 ? 2 : 1, is_home: true, difficulty: 3 }]);
    }
  }
  return { players, priors, fixturesByTeamGw, live, history };
}

/** Same season, but the results from `fromGw` onward are rewritten. */
function withRewrittenResults(dataset: Dataset, fromGw: number, factor: number): Dataset {
  const history = new Map<number, Array<Record<string, any>>>();
  for (const [id, rows] of dataset.history) {
    history.set(
      id,
      rows.map((entry) =>
        entry.round >= fromGw
          ? {
              ...entry,
              expected_goals: entry.expected_goals * factor,
              expected_assists: entry.expected_assists * factor,
              goals_scored: entry.goals_scored * factor,
              assists: entry.assists * factor,
              total_points: entry.total_points * factor,
            }
          : entry
      )
    );
  }
  const live = new Map<number, Map<number, { points: number; minutes: number }>>();
  for (const [gw, map] of dataset.live) {
    const next = new Map<number, { points: number; minutes: number }>();
    for (const [id, value] of map) next.set(id, gw >= fromGw ? { ...value, points: value.points * factor } : value);
    live.set(gw, next);
  }
  return { ...dataset, history, live };
}

const STRATEGY: Strategy = {
  weightPer90: 0.7,
  minPriorStartShare: 0.2,
  tripleCaptainThreshold: 9,
  benchBoostThreshold: 12,
  wildcardGainThreshold: 12,
  wildcardEarliestGw: 2,
  freeHitThreshold: 4,
};

function decisionsUpTo(result: ReturnType<typeof simulateSeason>, gw: number) {
  return {
    initialSquad: result.initialSquad,
    transfers: result.transfers.filter((transfer) => Number(transfer.gw) <= gw),
    chips: result.chipsUsed.filter((chip) => chip.gw <= gw),
    rows: result.rows.filter((entry) => Number(entry.gw) <= gw).map((entry) => ({ gw: entry.gw, captain: entry.captain })),
  };
}

function run(dataset: Dataset) {
  setSeasonWindow(GWS, TRAIN, HOLDOUT);
  setSeed(3);
  return simulateSeason(dataset, STRATEGY, "test");
}

describe("season harness is point in time", () => {
  it("keeps gameweek g decisions when the results of g and later are rewritten", () => {
    const base = run(buildDataset());
    const rewritten = run(withRewrittenResults(buildDataset(), 3, 5));
    // Decisions for GW1 and GW2 must be identical: only data from before those
    // deadlines may feed them.
    expect(decisionsUpTo(rewritten, 2)).toEqual(decisionsUpTo(base, 2));
  });

  it("is reproducible from a seed", () => {
    // Two runs of the same seed must decide the same squad; an unseeded draw
    // anywhere in the builder makes every reported mean unrepeatable.
    expect(decisionsUpTo(run(buildDataset()), 2)).toEqual(decisionsUpTo(run(buildDataset()), 2));
  });

  it("still sees the season total move when the future changes", () => {
    // Guards against a vacuous pass: the rewrite must actually reach the scoring.
    const base = run(buildDataset());
    const rewritten = run(withRewrittenResults(buildDataset(), 3, 5));
    expect(rewritten.total).not.toEqual(base.total);
  });

  it("changes decisions when an earlier gameweek is rewritten", () => {
    // Positive control: the same comparison detects a change when the data that
    // is supposed to matter moves.
    const base = run(buildDataset());
    const rewritten = run(withRewrittenResults(buildDataset(), 1, 5));
    expect(decisionsUpTo(rewritten, 2)).not.toEqual(decisionsUpTo(base, 2));
  });
});
