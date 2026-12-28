import { describe, expect, it } from "vitest";
import {
  buildGameweekPlan,
  renderPlanText,
  validateGameweekPlan,
  TRANSFER_NOISE_THRESHOLD,
} from "../services/gameweek_plan";

function player(
  id: number,
  name: string,
  position: string,
  elementType: number,
  xpts: number,
  extra: Record<string, any> = {}
) {
  return {
    id,
    web_name: name,
    element_type: elementType,
    position_short_name: position,
    team_short_name: "TST",
    team_id: 1,
    decision_expected_points: xpts,
    expected_minutes: 80,
    probability_start: 0.9,
    probability_appearance: 0.95,
    fixtures_count: 1,
    fixtures_summary: [{ opponent_short_name: "OPP", is_home: true, difficulty: 2 }],
    status: "a",
    news: "",
    chance_of_playing_next_round: 100,
    ...extra,
  };
}

const starters = [
  player(1, "Keeper", "GKP", 1, 4),
  player(2, "Def One", "DEF", 2, 5),
  player(3, "Def Two", "DEF", 2, 4.5),
  player(4, "Def Three", "DEF", 2, 4),
  player(5, "Mid One", "MID", 3, 6.5),
  player(6, "Mid Two", "MID", 3, 6),
  player(7, "Mid Three", "MID", 3, 5.5),
  player(8, "Mid Four", "MID", 3, 5),
  player(9, "Fwd One", "FWD", 4, 7.5),
  player(10, "Fwd Two", "FWD", 4, 5),
  player(11, "Fwd Three", "FWD", 4, 4),
];

const benchGk = player(12, "Bench Keeper", "GKP", 1, 0, { status: "i", news: "Knee injury", probability_start: 0 });
const bench = [
  player(13, "Bench One", "MID", 3, 3.8),
  player(14, "Bench Two", "DEF", 2, 3.2, { probability_start: 0.7 }),
  player(15, "Bench Three", "DEF", 2, 2.5),
];

function analysis() {
  return {
    decision_engine: {
      snapshot_id: "snap_gw18_cutoff17",
      starting_xi: starters,
      starting_xi_total_xpts: 56,
      bench_goalkeeper: benchGk,
      ordered_outfield_bench: bench,
      captain: starters[8],
      vice_captain: starters[1],
      recommended_formation_label: "3-4-3",
      formation_margin: 1.4,
      captaincy_margin: 0.6,
      runner_up_bench_utility_margin: 0.7,
    },
  };
}

const transferHold = {
  recommendation: "HOLD",
  recommendation_basis: "HOLD ties the best legal move.",
  horizon: 5,
  recommended_plan: { transfers_out: [], transfers_in: [], net_gain: 0, hit_cost: 0 },
};

const chipReport = {
  recommendations: [
    {
      chip: "BENCH_BOOST",
      status: "CONSIDER",
      available: true,
      estimated_gain: 9.51,
      expires_after_gameweek: 19,
      reason: "Your bench projects 9.5 xPts this gameweek.",
    },
  ],
};

const snapshot = {
  snapshot_id: "snap_gw18_cutoff17",
  prediction_gameweek: 18,
  historical_cutoff_gameweek: 17,
  snapshot_created_at: new Date().toISOString(),
};

function build(overrides: Record<string, any> = {}) {
  return buildGameweekPlan({
    team_id: 4107702,
    gameweek: 18,
    deadline: "2026-12-29T18:00:00Z",
    generated_at: new Date().toISOString(),
    snapshot,
    fetched_at: snapshot.snapshot_created_at,
    analysis: analysis(),
    transfer_result: transferHold,
    chip_report: chipReport,
    engine_version: "test-engine",
    model_version: "snap_gw18_cutoff17",
    ...overrides,
  });
}

describe("gameweek plan", () => {
  it("carries the eleven, the bench order, the captain and the vice", () => {
    const plan = build();
    expect(plan.starting_xi).toHaveLength(11);
    expect(plan.bench_order).toHaveLength(4);
    expect(plan.formation).toBe("3-4-3");
    expect(plan.captain?.web_name).toBe("Fwd One");
    expect(plan.vice_captain?.web_name).toBe("Def One");
    expect(plan.starting_xi.filter((p) => p.is_captain)).toHaveLength(1);
    expect(plan.starting_xi.filter((p) => p.is_vice)).toHaveLength(1);
    expect(plan.bench_order.map((p) => p.bench_order)).toEqual([1, 2, 3, 4]);
  });

  it("adds the captain bonus once and keeps the bench out of the XI total", () => {
    const plan = build();
    expect(plan.expected_points.starting_xi).toBeCloseTo(56, 2);
    expect(plan.expected_points.captain_bonus).toBeCloseTo(7.5, 2);
    expect(plan.expected_points.total).toBeCloseTo(63.5, 2);
    expect(plan.expected_points.bench).toBeCloseTo(9.5, 2);
  });

  it("passes its own contract check", () => {
    expect(validateGameweekPlan(build())).toEqual([]);
  });

  it("fails the contract when the formation label does not match the eleven", () => {
    const broken = build();
    broken.formation = "4-4-2";
    expect(validateGameweekPlan(broken).join(" ")).toContain("does not match");
  });

  it("fails the contract when a player appears twice", () => {
    const broken = build();
    broken.bench_order[0] = { ...broken.bench_order[0], player_id: broken.starting_xi[0].player_id };
    expect(validateGameweekPlan(broken).join(" ")).toContain("twice");
  });

  it("fails the contract when the captain is also the vice", () => {
    const broken = build();
    broken.vice_captain = broken.captain;
    expect(validateGameweekPlan(broken).join(" ")).toContain("captain and vice_captain");
  });

  it("refuses to build a plan when the engine returned nothing", () => {
    expect(() => build({ analysis: {} })).toThrow(/gameweek_plan_unavailable/);
  });

  it("warns about an unavailable player and a rotation risk", () => {
    const plan = build();
    expect(plan.warnings.join(" ")).toContain("Bench Keeper: availability:i");
    expect(plan.warnings.join(" ")).toContain("Bench Two: rotation-risk");
  });

  it("reports a transfer gain under the noise bar as a tie, not a recommendation", () => {
    const plan = build({
      transfer_result: {
        recommendation: "HOLD",
        horizon: 5,
        recommended_plan: { transfers_out: [], transfers_in: [], net_gain: 0.4, hit_cost: 0 },
      },
    });
    expect(plan.transfers?.decision).toBe("HOLD");
    expect(plan.transfers?.within_noise).toBe(true);
    expect(plan.transfers?.reason).toContain(String(TRANSFER_NOISE_THRESHOLD));
  });

  it("shows the chip, its gain and its expiry gameweek", () => {
    const plan = build();
    expect(plan.chip?.chip).toBe("BENCH_BOOST");
    expect(plan.chip?.estimated_gain).toBeCloseTo(9.51, 2);
    expect(plan.chip?.expires_after_gameweek).toBe(19);
  });

  it("flags stale data and a gameweek mismatch", () => {
    const old = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const plan = build({ fetched_at: old, snapshot: { ...snapshot, prediction_gameweek: 17 } });
    expect(plan.data_freshness.is_stale).toBe(true);
    expect(plan.warnings.join(" ")).toContain("data-freshness");
    expect(plan.warnings.join(" ")).toContain("gameweek-mismatch");
  });

  it("renders a text block the message workflow can read", () => {
    const text = renderPlanText(build());
    expect(text).toContain("GW18");
    expect(text).toContain("Captain Fwd One");
    expect(text).toContain("Transfers: HOLD");
    expect(text).toContain("BENCH_BOOST");
  });

  it("says plainly when it is showing a saved plan instead of a live one", () => {
    const plan = build({ source: "last_known_good", disclosure: "saved at 21:00" });
    expect(renderPlanText(plan)).toContain("NOTE: saved at 21:00");
  });
});
