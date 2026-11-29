import { describe, expect, it } from "vitest";
import {
  aggregateFromElement,
  aggregateFromHistory,
  chooseCaptain,
  DEFAULT_CAPTAIN_WEIGHTS,
  emptyAggregate,
  projectCaptainCandidate,
  CaptainAggregate,
} from "../services/captaincy_model";
import { recommendCaptaincy } from "../services/team_analyzer";

function aggregate(overrides: Partial<CaptainAggregate>): CaptainAggregate {
  return { ...emptyAggregate(3), matches: 8, appearances: 8, starts: 8, minutes: 700, ...overrides };
}

describe("captaincy model", () => {
  it("applies the positional preference to the captaincy score", () => {
    const base = aggregate({ position: 2, xg: 1, xa: 1, bonus: 5, clean_sheets: 4, goals_conceded: 8 });
    const neutral = projectCaptainCandidate(base, [{ difficulty: 3, is_home: true }], {
      ...DEFAULT_CAPTAIN_WEIGHTS,
      position_multiplier: { 1: 1, 2: 1, 3: 1, 4: 1 },
    });
    const shipped = projectCaptainCandidate(base, [{ difficulty: 3, is_home: true }]);
    expect(shipped.captain_score).toBeCloseTo(neutral.captain_score * 0.85, 3);
    expect(shipped.expected_points).toBeCloseTo(neutral.expected_points, 5);
  });

  it("gives a big expected-goals striker the armband over a clean-sheet defender", () => {
    const defender = aggregate({ position: 2, clean_sheets: 6, bonus: 8, goals_conceded: 6, xg: 0.2, xa: 0.2 });
    const striker = aggregate({ position: 4, xg: 6, xa: 2, bonus: 5 });
    const defenderScore = projectCaptainCandidate(defender, [{ difficulty: 2, is_home: true }]);
    const strikerScore = projectCaptainCandidate(striker, [{ difficulty: 2, is_home: true }]);
    expect(strikerScore.captain_score).toBeGreaterThan(defenderScore.captain_score);
  });

  it("discounts a rotation risk instead of trusting his per-90 rates", () => {
    const starter = aggregate({ xg: 4, xa: 2, bonus: 4 });
    const benchPlayer = aggregate({ xg: 4, xa: 2, bonus: 4, starts: 1, appearances: 4, minutes: 200 });
    const starterProjection = projectCaptainCandidate(starter, [{ difficulty: 3, is_home: true }]);
    const benchProjection = projectCaptainCandidate(benchPlayer, [{ difficulty: 3, is_home: true }]);
    expect(benchProjection.rotation_risk).toBe(true);
    expect(benchProjection.captain_score).toBeLessThan(starterProjection.captain_score);
    expect(benchProjection.probability_start).toBeLessThan(starterProjection.probability_start);
  });

  it("values a home fixture above the same fixture away", () => {
    const base = aggregate({ xg: 4, xa: 3, bonus: 3 });
    const home = projectCaptainCandidate(base, [{ difficulty: 3, is_home: true }]);
    const away = projectCaptainCandidate(base, [{ difficulty: 3, is_home: false }]);
    expect(home.expected_points).toBeGreaterThan(away.expected_points);
  });

  it("values an easier fixture above a harder one", () => {
    const base = aggregate({ xg: 4, xa: 3, bonus: 3 });
    const easy = projectCaptainCandidate(base, [{ difficulty: 2, is_home: true }]);
    const hard = projectCaptainCandidate(base, [{ difficulty: 5, is_home: true }]);
    expect(easy.expected_points).toBeGreaterThan(hard.expected_points);
  });

  it("adds up a double gameweek instead of averaging it away", () => {
    const base = aggregate({ xg: 4, xa: 3, bonus: 3 });
    const single = projectCaptainCandidate(base, [{ difficulty: 3, is_home: true }]);
    const double = projectCaptainCandidate(base, [
      { difficulty: 3, is_home: true },
      { difficulty: 3, is_home: false },
    ]);
    expect(double.expected_points).toBeGreaterThan(single.expected_points);
  });

  it("chooses the highest captaincy score and names a vice captain", () => {
    const choice = chooseCaptain([
      { id: 1, meta: "defender", aggregate: aggregate({ position: 2, clean_sheets: 6, bonus: 6 }), fixtures: [{ difficulty: 2, is_home: true }] },
      { id: 2, meta: "striker", aggregate: aggregate({ position: 4, xg: 6, xa: 2, bonus: 5 }), fixtures: [{ difficulty: 2, is_home: true }] },
      { id: 3, meta: "midfielder", aggregate: aggregate({ position: 3, xg: 2, xa: 4, bonus: 3 }), fixtures: [{ difficulty: 4, is_home: false }] },
    ]);
    expect(choice.captain?.id).toBe(2);
    expect(choice.vice_captain?.id).not.toBe(2);
    expect(choice.projection?.captain_score).toBeGreaterThan(0);
  });

  it("returns an empty choice when there is nobody to captain", () => {
    const choice = chooseCaptain([]);
    expect(choice.captain).toBeNull();
    expect(choice.vice_captain).toBeNull();
  });

  it("builds an aggregate from match history rows", () => {
    const built = aggregateFromHistory(
      4,
      [
        { minutes: 90, starts: 1, goals_scored: 1, expected_goals: "0.8", expected_assists: "0.2", bonus: 3 },
        { minutes: 0, starts: 0, goals_scored: 0, expected_goals: "0.0", expected_assists: "0.0", bonus: 0 },
        { minutes: 75, starts: 1, goals_scored: 0, expected_goals: "0.3", expected_assists: "0.4", bonus: 1 },
      ],
      3
    );
    expect(built.appearances).toBe(2);
    expect(built.starts).toBe(2);
    expect(built.minutes).toBe(165);
    expect(built.goals).toBe(1);
    expect(built.xg).toBeCloseTo(1.1, 5);
    expect(built.xa).toBeCloseTo(0.6, 5);
    expect(built.bonus).toBe(4);
  });

  it("reads a bootstrap element into an aggregate", () => {
    const built = aggregateFromElement(
      {
        element_type: 4,
        minutes: 630,
        starts: 7,
        goals_scored: 5,
        assists: 2,
        expected_goals: "4.2",
        expected_assists: "1.4",
        bonus: 6,
        saves: 0,
        clean_sheets: 0,
        goals_conceded: 0,
        yellow_cards: 1,
        red_cards: 0,
      },
      8
    );
    expect(built.position).toBe(4);
    expect(built.matches).toBe(8);
    expect(built.appearances).toBe(8);
    expect(built.starts).toBe(7);
    expect(built.xg).toBeCloseTo(4.2, 5);
  });
});

describe("my team captaincy recommendation", () => {
  const defender = {
    id: 1,
    web_name: "Steady Defender",
    element_type: 2,
    team: 10,
    expert_score: 9.5,
    minutes: 720,
    starts: 8,
    expected_goals: "0.2",
    expected_assists: "0.3",
    bonus: 6,
    clean_sheets: 4,
    goals_conceded: 9,
  };
  const striker = {
    id: 2,
    web_name: "Star Striker",
    element_type: 4,
    team: 11,
    expert_score: 7.2,
    minutes: 690,
    starts: 8,
    expected_goals: "6.1",
    expected_assists: "1.8",
    bonus: 5,
    clean_sheets: 0,
    goals_conceded: 0,
  };

  it("falls back to the expert score when no fixture context is supplied", () => {
    const result = recommendCaptaincy([striker, defender]);
    expect(result.captain?.id).toBe(1);
    expect(result.model).toBeUndefined();
  });

  it("captains the striker once the captaincy model has fixture context", () => {
    const result = recommendCaptaincy([defender, striker], {
      fixturesByTeam: new Map([
        [10, [{ difficulty: 4, is_home: false }]],
        [11, [{ difficulty: 2, is_home: true }]],
      ]),
      finishedGameweeks: 11,
    });
    expect(result.captain?.id).toBe(2);
    expect(result.model).toBe("captaincy.v1");
    expect(result.captain_expected_points).toBeGreaterThan(0);
    expect(result.vice_captain?.id).toBe(1);
    expect(result.captain_reason).toContain("expected points");
  });

  it("keeps the shipped default weights stable", () => {
    expect(DEFAULT_CAPTAIN_WEIGHTS.ceiling).toBe(2);
    expect(DEFAULT_CAPTAIN_WEIGHTS.position_multiplier[4]).toBeGreaterThan(DEFAULT_CAPTAIN_WEIGHTS.position_multiplier[2]);
  });
});
