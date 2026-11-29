import { describe, expect, it } from "vitest";
import { buildEngineProjections } from "../services/engine_projection";

const FIXTURES = [
  { event: 1, team_h: 1, team_a: 2, team_h_score: 2, team_a_score: 0, finished: true },
  { event: 2, team_h: 2, team_a: 1, team_h_score: null, team_a_score: null, finished: false },
];

function row(round: number, goals: number) {
  return {
    round,
    minutes: 90,
    starts: 1,
    expected_goals: goals,
    expected_assists: 0,
    goals_scored: goals,
    assists: 0,
    bonus: 0,
    saves: 0,
    clean_sheets: 0,
    goals_conceded: 0,
    defensive_contribution: 0,
    yellow_cards: 0,
    red_cards: 0,
    total_points: goals * 4,
  };
}

const PLAYERS = [{ id: 7, position: 4, team: 1, price: 80 }];

describe("point-in-time projections", () => {
  it("ignores the gameweek being projected", () => {
    // A player who scored a hat-trick in the very gameweek we are projecting must
    // look exactly the same as one who did nothing, because that result is not
    // known when the decision is made.
    const withoutResult = buildEngineProjections({
      players: PLAYERS,
      fixtures: FIXTURES,
      histories: { 7: [row(1, 1)] },
      gameweek: 2,
    });
    const withResult = buildEngineProjections({
      players: PLAYERS,
      fixtures: FIXTURES,
      histories: { 7: [row(1, 1), row(2, 3)] },
      gameweek: 2,
    });
    expect(withResult.get(7)).toBeCloseTo(withoutResult.get(7)!, 9);
  });

  it("uses every gameweek before the one being projected", () => {
    const quiet = buildEngineProjections({
      players: PLAYERS,
      fixtures: FIXTURES,
      histories: { 7: [row(1, 0)] },
      gameweek: 2,
    });
    const hot = buildEngineProjections({
      players: PLAYERS,
      fixtures: FIXTURES,
      histories: { 7: [row(1, 3)] },
      gameweek: 2,
    });
    expect(hot.get(7)!).toBeGreaterThan(quiet.get(7)!);
  });
});
