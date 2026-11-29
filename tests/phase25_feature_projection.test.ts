import { describe, expect, it } from "vitest";
import {
  FEATURE_NAMES,
  buildFixturesByTeamGw,
  buildTeamForm,
  computeFeatureVector,
  describeProjection,
  explainProjection,
  featureProjectionEnabled,
  predictPoints,
  priorFromHistoryPast,
  projectAll,
  type FeatureModelFile,
  type FeatureVector,
} from "../services/feature_projection";
import { buildDecisionSquadFromPlayers } from "../services/decision_engine";
import { PredictionSnapshot } from "../services/prediction_contract";

function row(round: number, minutes: number, points: number, extra: Record<string, any> = {}) {
  return {
    round,
    minutes,
    total_points: points,
    expected_goals: 0.3,
    expected_assists: 0.2,
    bonus: 0,
    saves: 0,
    clean_sheets: 0,
    selected: 100000,
    value: 75,
    transfers_balance: 0,
    xP: points,
    ict_index: 5,
    threat: 10,
    creativity: 10,
    influence: 10,
    bps: 10,
    expected_goals_conceded: 1,
    ...extra,
  };
}

const player = { name: "Test", position: 4, team: 7, price: 85 };

function fixturesFor(gw: number, difficulty = 2, isHome = true) {
  return new Map([[`7-${gw}`, [{ opponent: 9, is_home: isHome, difficulty }]]]);
}

function baseInputs(history: Array<Record<string, any>>, gw = 6) {
  return {
    history,
    player,
    gw,
    fixturesByTeamGw: fixturesFor(gw),
    teamForm: new Map<string, { gf: number; ga: number }>(),
    prior: { xg90: 0.4, startShare: 0.8 },
  };
}

function identityModel(): FeatureModelFile {
  // A model whose weights are zero except one feature, so the arithmetic is
  // checkable by hand.
  const index = FEATURE_NAMES.indexOf("pointsPerGame5");
  const weights = FEATURE_NAMES.map(() => 0);
  weights[index] = 1;
  const mean = FEATURE_NAMES.map(() => 0);
  const sd = FEATURE_NAMES.map(() => 1);
  return { models: { "4": { weights, mean, sd, intercept: 2 } } };
}

describe("feature projection", () => {
  it("builds the vector from rows before the gameweek only", () => {
    const history = [row(1, 90, 5), row(2, 90, 7), row(3, 60, 2), row(4, 90, 4), row(5, 90, 6)];
    const vector = computeFeatureVector(baseInputs(history, 6));
    expect(vector).not.toBeNull();
    expect(vector!.pointsPerGame5).toBeCloseTo(4.8, 6);
    expect(vector!.minutes5).toBeCloseTo(84, 6);
    // Every one of the last five games reached 60 minutes, so the start share is
    // one: the feature counts 60+ minutes as a start, which is what FPL pays on.
    expect(vector!.startShare5).toBeCloseTo(1, 6);
    expect(vector!.priorXg90).toBeCloseTo(0.4, 6);
  });

  it("ignores the gameweek being predicted and everything after it", () => {
    const before = [row(1, 90, 5), row(2, 90, 7), row(3, 90, 3), row(4, 90, 4), row(5, 90, 6)];
    const withFuture = [...before, row(6, 90, 20), row(7, 90, 20)];
    const honest = computeFeatureVector(baseInputs(before, 6));
    const polluted = computeFeatureVector(baseInputs(withFuture, 6));
    expect(polluted).not.toBeNull();
    expect(polluted!.pointsPerGame5).toBeCloseTo(honest!.pointsPerGame5, 9);
    expect(polluted!.ownership).toBeCloseTo(honest!.ownership, 9);
    // Positive control: the same comparison does move when an earlier week
    // changes, so a pass above is not vacuous.
    const changed = computeFeatureVector(baseInputs([row(1, 90, 50), ...before.slice(1)], 6));
    expect(Math.abs(changed!.pointsPerGame5 - honest!.pointsPerGame5)).toBeGreaterThan(1);
  });

  it("refuses to describe a player it cannot see", () => {
    expect(computeFeatureVector(baseInputs([row(1, 90, 5), row(2, 90, 6)], 3))).toBeNull();
    expect(computeFeatureVector(baseInputs([row(1, 10, 1), row(2, 5, 0), row(3, 20, 1)], 4))).toBeNull();
  });

  it("predicts from the weights and says what drove the number", () => {
    const history = [row(1, 90, 5), row(2, 90, 7), row(3, 60, 2), row(4, 90, 4), row(5, 90, 6)];
    const vector = computeFeatureVector(baseInputs(history, 6))!;
    const model = identityModel().models["4"];
    expect(predictPoints(model, vector)).toBeCloseTo(2 + 4.8, 6);
    const sentence = describeProjection(model, vector, 6.8);
    expect(sentence).toContain("6.8");
    expect(sentence).toContain("points per game");
    expect(sentence).toContain("driven by");
    expect(explainProjection(model, vector, 1)[0].feature).toBe("pointsPerGame5");
  });

  it("projects every player it can and leaves the rest alone", () => {
    const history = [row(1, 90, 5), row(2, 90, 7), row(3, 90, 3), row(4, 90, 4), row(5, 90, 6)];
    const players = new Map([
      [1, { name: "A", position: 4, team: 7, price: 85 }],
      [2, { name: "B", position: 4, team: 7, price: 85 }],
    ]);
    const result = projectAll({
      players,
      historyFor: (id) => (id === 1 ? history : []),
      priorFor: () => null,
      gw: 6,
      fixturesByTeamGw: fixturesFor(6),
      teamForm: new Map(),
      modelFile: identityModel(),
    });
    expect(result.points.size).toBe(1);
    expect(result.points.get(1)).toBeCloseTo(2 + 5, 6);
    expect(result.points.has(2)).toBe(false);
  });

  it("reads last season's rates without turning missing data into zero rates", () => {
    expect(priorFromHistoryPast([])).toBeNull();
    expect(priorFromHistoryPast(null)).toBeNull();
    const prior = priorFromHistoryPast([{ minutes: 2700, starts: 30, games: 34, expected_goals: 15 }]);
    expect(prior!.startShare).toBeCloseTo(30 / 34, 6);
    expect(prior!.xg90).toBeCloseTo(15 / 30, 6);
  });

  it("counts only finished fixtures in team form", () => {
    const fixtures = [
      { event: 1, finished: true, team_h: 7, team_a: 9, team_h_score: 3, team_a_score: 1 },
      { event: 2, finished: false, team_h: 7, team_a: 9, team_h_score: 9, team_a_score: 9 },
    ];
    const form = buildTeamForm(fixtures);
    expect(form.get("7-1")).toEqual({ gf: 3, ga: 1 });
    expect(form.get("7-2")).toBeUndefined();
    const byTeam = buildFixturesByTeamGw([
      { event: 3, team_h: 7, team_a: 9, team_h_difficulty: 2, team_a_difficulty: 5 },
    ]);
    expect(byTeam.get("7-3")![0]).toEqual({ opponent: 9, is_home: true, difficulty: 2 });
    expect(byTeam.get("9-3")![0]).toEqual({ opponent: 7, is_home: false, difficulty: 5 });
  });

  it("is off unless it is switched on", () => {
    expect(featureProjectionEnabled({})).toBe(false);
    expect(featureProjectionEnabled({ FPL_FEATURE_PROJECTION: "0" })).toBe(false);
    expect(featureProjectionEnabled({ FPL_FEATURE_PROJECTION: "1" })).toBe(true);
    expect(featureProjectionEnabled({ FPL_FEATURE_PROJECTION: "true" })).toBe(true);
  });
});

describe("the decision engine uses the feature model when it is given one", () => {
  const snapshot = new PredictionSnapshot({
    snapshot_id: "snapshot_gw13_feature_test",
    boundary: {
      last_finished_gameweek: 12,
      in_progress_gameweek: null,
      prediction_gameweek: 13,
      historical_cutoff_gameweek: 12,
    } as any,
  });

  const squad = [
    {
      id: 1,
      web_name: "Test Forward",
      element_type: 4,
      team: 7,
      now_cost: 85,
      status: "a",
      minutes: 900,
    },
  ];
  const history: Record<number, Array<Record<string, any>>> = {
    1: [row(8, 90, 5), row(9, 90, 7), row(10, 90, 3), row(11, 90, 4), row(12, 90, 6)],
  };
  const fixtures = [
    { event: 13, team_h: 7, team_a: 9, team_h_difficulty: 2, team_a_difficulty: 5, finished: false },
  ];

  it("reports the model it used and why", () => {
    const withModel = buildDecisionSquadFromPlayers({
      players: squad,
      snapshot,
      allFixtures: fixtures,
      allTeams: [{ id: 7, short_name: "HOM" }, { id: 9, short_name: "AWY" }],
      playerHistories: history,
      playerPriors: { 1: [{ minutes: 2700, starts: 30, games: 34, expected_goals: 15 }] },
      featureModel: identityModel(),
    });
    const player = withModel[0];
    expect(player.projection_source).toBe("feature_model");
    expect(player.raw_expected_points).toBeCloseTo(2 + 5, 4);
    expect(player.projection_reason).toContain("points per game");

    const withoutModel = buildDecisionSquadFromPlayers({
      players: squad,
      snapshot,
      allFixtures: fixtures,
      allTeams: [{ id: 7, short_name: "HOM" }, { id: 9, short_name: "AWY" }],
      playerHistories: history,
    });
    expect(withoutModel[0].projection_source).toBe("expected_points_model");
    expect(withoutModel[0].projection_reason).toBeNull();
  });
});

describe("team news scales the projection", () => {
  const snapshot = new PredictionSnapshot({
    snapshot_id: "snapshot_gw13_availability_test",
    boundary: {
      last_finished_gameweek: 12,
      in_progress_gameweek: null,
      prediction_gameweek: 13,
      historical_cutoff_gameweek: 12,
    } as any,
  });
  const history: Record<number, Array<Record<string, any>>> = {
    1: [row(8, 90, 5), row(9, 90, 7), row(10, 90, 3), row(11, 90, 4), row(12, 90, 6)],
  };
  const fixtures = [
    { event: 13, team_h: 7, team_a: 9, team_h_difficulty: 2, team_a_difficulty: 5, finished: false },
  ];
  const build = (chance: number | null) =>
    buildDecisionSquadFromPlayers({
      players: [
        {
          id: 1,
          web_name: "Test Forward",
          element_type: 4,
          team: 7,
          now_cost: 85,
          status: "d",
          chance_of_playing_next_round: chance,
          minutes: 900,
        },
      ],
      snapshot,
      allFixtures: fixtures,
      allTeams: [{ id: 7, short_name: "HOM" }, { id: 9, short_name: "AWY" }],
      playerHistories: history,
      playerPriors: { 1: [{ minutes: 2700, starts: 30, games: 34, expected_goals: 15 }] },
      featureModel: identityModel(),
    })[0];

  it("keeps the full projection when the club says nothing", () => {
    expect(build(null).raw_expected_points).toBeCloseTo(7, 4);
  });

  it("cuts it to the stated chance of playing", () => {
    const doubtful = build(25);
    expect(doubtful.raw_expected_points).toBeCloseTo(1.75, 4);
    expect(doubtful.projection_reason).toContain("25% chance of playing");
  });
});
