import { describe, expect, it } from "vitest";
import {
  blendIntoProjections,
  buildEngineProjections,
  fixturesForGameweek,
  ratingsFromFixtures,
  teamSamplesFromFixtures,
} from "../services/engine_projection";
import { applyProjectionBlend } from "../services/catchup_service";

const FIXTURES = [
  { event: 1, team_h: 1, team_a: 2, team_h_score: 3, team_a_score: 0, finished: true },
  { event: 1, team_h: 3, team_a: 4, team_h_score: 1, team_a_score: 1, finished: true },
  { event: 2, team_h: 2, team_a: 1, team_h_score: null, team_a_score: null, finished: false },
  { event: 2, team_h: 4, team_a: 3, team_h_score: null, team_a_score: null, finished: false },
];

const STRIKER_HISTORY = [
  {
    round: 1,
    minutes: 90,
    starts: 1,
    expected_goals: 0.8,
    expected_assists: 0.3,
    goals_scored: 1,
    assists: 0,
    bonus: 2,
    saves: 0,
    clean_sheets: 0,
    goals_conceded: 0,
    defensive_contribution: 2,
    yellow_cards: 0,
    red_cards: 0,
    total_points: 11,
  },
  {
    round: 2,
    minutes: 90,
    starts: 1,
    expected_goals: 0.6,
    expected_assists: 0.2,
    goals_scored: 1,
    assists: 0,
    bonus: 1,
    saves: 0,
    clean_sheets: 0,
    goals_conceded: 0,
    defensive_contribution: 3,
    yellow_cards: 0,
    red_cards: 0,
    total_points: 8,
  },
];

describe("engine projections on live data", () => {
  it("builds two team samples per finished fixture", () => {
    const samples = teamSamplesFromFixtures(FIXTURES);
    expect(samples).toHaveLength(4);
    const home = samples.find((sample) => sample.team === 1)!;
    expect(home.goalsFor).toBe(3);
    expect(home.goalsAgainst).toBe(0);
    expect(home.wasHome).toBe(true);
  });

  it("fits ratings so the stronger side has the higher attack", () => {
    const ratings = ratingsFromFixtures(FIXTURES);
    expect(ratings.attack.get(1)!).toBeGreaterThan(ratings.attack.get(2)!);
  });

  it("maps the upcoming gameweek to each team", () => {
    const byTeam = fixturesForGameweek(FIXTURES, 2);
    expect(byTeam.get(1)).toEqual({ opponent: 2, isHome: false });
    expect(byTeam.get(2)).toEqual({ opponent: 1, isHome: true });
  });

  it("projects a starting striker above a squad player who never plays", () => {
    const projections = buildEngineProjections({
      players: [
        { id: 10, position: 4, team: 1, price: 90 },
        { id: 11, position: 4, team: 1, price: 45 },
      ],
      fixtures: FIXTURES,
      histories: { 10: STRIKER_HISTORY, 11: [] },
      gameweek: 2,
    });
    expect(projections.get(10)!).toBeGreaterThan(2);
    expect(projections.get(10)!).toBeGreaterThan(projections.get(11)!);
  });

  it("uses market goals when the bookmaker expects a different scoreline", () => {
    const base = buildEngineProjections({
      players: [{ id: 10, position: 4, team: 1, price: 90 }],
      fixtures: FIXTURES,
      histories: { 10: STRIKER_HISTORY },
      gameweek: 2,
    });
    // Team 1 is away at team 2. A market that expects a tight, low-scoring
    // game must pull the striker below the ratings' own expectation.
    const withMarket = buildEngineProjections({
      players: [{ id: 10, position: 4, team: 1, price: 90 }],
      fixtures: FIXTURES,
      histories: { 10: STRIKER_HISTORY },
      gameweek: 2,
      market: new Map([["2-1", { home: 0.4, away: 0.3 }]]),
    });
    expect(withMarket.get(10)!).toBeLessThan(base.get(10)!);
  });

  it("blends two projections with the tuned weight", () => {
    const blended = blendIntoProjections(new Map([[1, 6]]), new Map([[1, 2]]), 0.7);
    expect(blended.get(1)).toBeCloseTo(4.8, 5);
  });
});

describe("shortlist blend", () => {
  it("re-ranks by the blended value and keeps three per position", () => {
    const players = [
      { element: 1, name: "A", position: "MID", team: 1, owned: 5, pointsPerGame: 4, form: 4, expectedPoints: 20, fixtureFactor: 1 },
      { element: 2, name: "B", position: "MID", team: 1, owned: 5, pointsPerGame: 4, form: 4, expectedPoints: 19, fixtureFactor: 1 },
      { element: 3, name: "C", position: "MID", team: 1, owned: 5, pointsPerGame: 4, form: 4, expectedPoints: 18, fixtureFactor: 1 },
      { element: 4, name: "D", position: "MID", team: 1, owned: 5, pointsPerGame: 4, form: 4, expectedPoints: 17, fixtureFactor: 1 },
    ];
    const blended = new Map([
      [1, 10],
      [2, 30],
      [3, 29],
      [4, 28],
    ]);
    const out = applyProjectionBlend(players, blended, 4);
    expect(out).toHaveLength(3);
    expect(out.map((row) => row.name)).toEqual(["B", "C", "D"]);
    expect(out[0].expectedPoints).toBe(30);
    expect(out[0].per90ExpectedPoints).toBe(19);
  });
});
