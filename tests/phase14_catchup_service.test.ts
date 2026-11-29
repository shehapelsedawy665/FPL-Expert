import { describe, expect, it } from "vitest";
import {
  catchUpPlan,
  fixtureFactor,
  rankDifferentials,
  remainingFixturesByTeam,
  type FormPlayer,
} from "../services/catchup_service";

const players: FormPlayer[] = [
  { element: 1, name: "Template", position: "MID", team: 1, owned: 42, pointsPerGame: 6.5, form: 7 },
  { element: 2, name: "Differential", position: "MID", team: 2, owned: 4, pointsPerGame: 5.5, form: 8 },
  { element: 3, name: "Cold", position: "FWD", team: 3, owned: 9, pointsPerGame: 2.0, form: 1 },
  { element: 4, name: "Injured", position: "DEF", team: 1, owned: 3, pointsPerGame: 0, form: 0 },
];

const loads = new Map([
  [1, { games: 5, averageDifficulty: 2 }],
  [2, { games: 5, averageDifficulty: 2 }],
  [3, { games: 5, averageDifficulty: 5 }],
]);

describe("fixtureFactor", () => {
  it("lifts easy runs and trims hard ones", () => {
    expect(fixtureFactor({ games: 5, averageDifficulty: 2 })).toBeGreaterThan(1);
    expect(fixtureFactor({ games: 5, averageDifficulty: 5 })).toBeLessThan(1);
    expect(fixtureFactor(undefined)).toBe(1);
  });

  it("stays inside a sane band", () => {
    expect(fixtureFactor({ games: 3, averageDifficulty: 1 })).toBeLessThanOrEqual(1.15);
    expect(fixtureFactor({ games: 3, averageDifficulty: 5 })).toBeGreaterThanOrEqual(0.85);
  });
});

describe("remainingFixturesByTeam", () => {
  const fixtures = [
    { event: 12, team_h: 1, team_a: 2, team_h_difficulty: 2, team_a_difficulty: 4 },
    { event: 13, team_h: 2, team_a: 3, team_h_difficulty: 3, team_a_difficulty: 5 },
    { event: 20, team_h: 1, team_a: 3, team_h_difficulty: 2, team_a_difficulty: 3 },
  ];

  it("counts only the gameweeks from the starting point", () => {
    const loadsFrom13 = remainingFixturesByTeam(fixtures, 13);
    expect(loadsFrom13.get(1)?.games).toBe(1);
    expect(loadsFrom13.get(2)?.games).toBe(1);
    expect(loadsFrom13.get(3)?.games).toBe(2);
  });

  it("averages the difficulty the team actually faces", () => {
    const all = remainingFixturesByTeam(fixtures, 12);
    expect(all.get(2)?.averageDifficulty).toBe(3.5);
  });
});

describe("rankDifferentials", () => {
  it("drops the players everyone already owns", () => {
    const ranked = rankDifferentials(players, loads, 6, { limit: 5 });
    expect(ranked.map((player) => player.name)).not.toContain("Template");
  });

  it("drops players who are not scoring", () => {
    const ranked = rankDifferentials(players, loads, 6, { limit: 5 });
    expect(ranked.map((player) => player.name)).not.toContain("Injured");
  });

  it("excludes the players the rivals already own", () => {
    const ranked = rankDifferentials(players, loads, 6, { limit: 5, exclude: new Set([2]) });
    expect(ranked.map((player) => player.name)).not.toContain("Differential");
  });

  it("scores the rest over the remaining gameweeks", () => {
    const ranked = rankDifferentials(players, loads, 6, { limit: 5 });
    expect(ranked).toHaveLength(2);
    const differential = ranked.find((player) => player.name === "Differential")!;
    expect(differential.expectedPoints).toBeGreaterThan(0);
    expect(differential.fixtureFactor).toBe(1.05);
  });
});

describe("catchUpPlan", () => {
  it("calls a small gap over many weeks comfortable", () => {
    expect(catchUpPlan(20, 27).verdict).toBe("comfortable");
    expect(catchUpPlan(20, 27).perGameweek).toBe(0.7);
  });

  it("calls a big gap over few weeks unrealistic", () => {
    expect(catchUpPlan(148, 6).verdict).toBe("unrealistic");
  });

  it("sits between the two for the middle cases", () => {
    expect(catchUpPlan(60, 20).verdict).toBe("doable");
    expect(catchUpPlan(70, 10).verdict).toBe("hard");
  });

  it("does not divide by zero", () => {
    const plan = catchUpPlan(10, 0);
    expect(plan.verdict).toBe("unrealistic");
    expect(Number.isFinite(plan.perGameweek)).toBe(true);
  });
});
