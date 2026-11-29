import { describe, expect, it } from "vitest";
import { buildTicker } from "../services/fixture_ticker";

const teams = [
  { id: 1, short_name: "ARS" },
  { id: 2, short_name: "LIV" },
  { id: 3, short_name: "MCI" },
];

const fixtures = [
  { event: 13, team_h: 1, team_a: 2, team_h_difficulty: 2, team_a_difficulty: 5 },
  { event: 14, team_h: 3, team_a: 1, team_h_difficulty: 4, team_a_difficulty: 2 },
  { event: 20, team_h: 1, team_a: 3, team_h_difficulty: 3, team_a_difficulty: 3 },
];

describe("buildTicker", () => {
  const rows = buildTicker(fixtures, teams, 13, 6);

  it("gives every team its own run of fixtures", () => {
    expect(rows.map((row) => row.team).sort()).toEqual(["ARS", "LIV", "MCI"]);
  });

  it("records the opponent and the venue", () => {
    const ars = rows.find((row) => row.team === "ARS")!;
    expect(ars.fixtures[0]).toEqual({ gameweek: 13, opponent: "LIV", home: true, difficulty: 2 });
    expect(ars.fixtures[1]).toEqual({ gameweek: 14, opponent: "MCI", home: false, difficulty: 2 });
  });

  it("sorts the softest average run first", () => {
    const ars = rows.find((row) => row.team === "ARS")!;
    const liv = rows.find((row) => row.team === "LIV")!;
    expect(ars.averageDifficulty).toBeLessThan(liv.averageDifficulty);
    expect(rows[0].team).toBe("ARS");
  });

  it("counts the soft games", () => {
    const ars = rows.find((row) => row.team === "ARS")!;
    expect(ars.softGames).toBe(2);
  });

  it("ignores gameweeks before the starting point", () => {
    const later = buildTicker(fixtures, teams, 14, 6);
    const ars = later.find((row) => row.team === "ARS")!;
    expect(ars.fixtures.map((fixture) => fixture.gameweek)).toEqual([14, 20]);
  });

  it("respects the horizon", () => {
    const short = buildTicker(fixtures, teams, 13, 1);
    expect(short.find((row) => row.team === "ARS")!.fixtures).toHaveLength(1);
  });
});
