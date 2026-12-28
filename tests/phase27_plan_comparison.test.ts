import { describe, expect, it } from "vitest";
import { buildGameweekPlan } from "../services/gameweek_plan";
import { comparePlans, type MessagePlan } from "../services/plan_comparison";

function p(id: number, name: string, position: string, type: number, xpts: number, extra: Record<string, any> = {}) {
  return {
    id,
    web_name: name,
    element_type: type,
    position_short_name: position,
    team_short_name: "TST",
    decision_expected_points: xpts,
    expected_minutes: 80,
    probability_start: 0.9,
    probability_appearance: 0.95,
    fixtures_count: 1,
    fixtures_summary: [{ opponent_short_name: "OPP", is_home: true, difficulty: 2 }],
    status: "a",
    news: "",
    ...extra,
  };
}

const starters = [
  p(1, "Raya", "GKP", 1, 3.91),
  p(115, "De Cuyper", "DEF", 2, 6.02),
  p(8, "Van Hecke", "DEF", 2, 4.71),
  p(9, "Hill", "DEF", 2, 4.41),
  p(60, "Groß", "MID", 3, 5.22),
  p(366, "Gibbs-White", "MID", 3, 5.13),
  p(427, "Mbeumo", "MID", 3, 4.59),
  p(480, "Wirtz", "MID", 3, 4.07),
  p(411, "Haaland", "FWD", 4, 6.46),
  p(497, "Thiago", "FWD", 4, 4.26),
  p(112, "Evanilson", "FWD", 4, 3.87, { expected_minutes: 70.7, probability_start: 0.8265 }),
];

const bench = [
  p(259, "Belloumi", "MID", 3, 3.78, { probability_appearance: 0.99 }),
  p(124, "Calafiori", "DEF", 2, 3.21, { probability_appearance: 0.9046 }),
  p(286, "Diop", "DEF", 2, 2.52),
];

function plan() {
  return buildGameweekPlan({
    team_id: 4107702,
    gameweek: 18,
    deadline: "2026-12-29T18:00:00Z",
    generated_at: "2026-12-28T20:00:00.000Z",
    snapshot: { snapshot_id: "snap_gw18_cutoff17", prediction_gameweek: 18 },
    fetched_at: "2026-12-28T19:55:00.000Z",
    analysis: {
      decision_engine: {
        snapshot_id: "snap_gw18_cutoff17",
        starting_xi: starters,
        starting_xi_total_xpts: 52.65,
        bench_goalkeeper: p(79, "Dubravka", "GKP", 1, 0),
        ordered_outfield_bench: bench,
        captain: starters[8],
        vice_captain: starters[1],
        recommended_formation_label: "3-4-3",
        formation_margin: 1.2,
        captaincy_margin: 0.44,
        runner_up_bench_utility_margin: 0.3,
      },
    },
    transfer_result: {
      recommendation: "HOLD",
      horizon: 5,
      recommended_plan: { transfers_out: [], transfers_in: [], net_gain: 0, hit_cost: 0 },
    },
    chip_report: {
      recommendations: [
        {
          chip: "BENCH_BOOST",
          status: "CONSIDER",
          available: true,
          estimated_gain: 9.51,
          expires_after_gameweek: 19,
          reason: "Your bench projects 9.5 xPts.",
        },
      ],
    },
  });
}

const gw18Message: MessagePlan = {
  gameweek: 18,
  formation: "3-4-3",
  starting_xi: ["Raya", "De Cuyper", "Van Hecke", "Bogle", "Groß", "Gibbs-White", "Mbeumo", "Wirtz", "Haaland", "Thiago", "Evanilson"],
  bench: ["Calafiori", "Belloumi", "Diop", "Dubravka"],
  captain: "Haaland",
  vice_captain: "Evanilson",
  transfer: { out: "Hill", in: "Bogle" },
  chip: "BENCH_BOOST",
  expected_points: { Evanilson: 6.2, Haaland: 7.3 },
  bench_points: 11.7,
};

describe("message plan versus the authoritative plan", () => {
  const comparison = comparePlans(gw18Message, plan());
  const causes = comparison.disagreements.map((item) => item.cause);

  it("agrees on the captain and does not report him", () => {
    expect(comparison.disagreements.some((item) => item.topic === "captain")).toBe(false);
  });

  it("explains the transfer disagreement with the exhaustive search and the noise bar", () => {
    const transfer = comparison.disagreements.find((item) => item.topic === "transfer")!;
    expect(transfer.authoritative).toBe("HOLD");
    expect(transfer.cause).toBe("transfer_search_and_noise_threshold");
    expect(transfer.evidence).toContain("exhaustively");
  });

  it("explains the vice-captain disagreement by the joint pair expectation", () => {
    const vice = comparison.disagreements.find((item) => item.topic === "vice_captain")!;
    expect(vice.authoritative).toBe("De Cuyper");
    expect(vice.message).toBe("Evanilson");
    expect(vice.cause).toBe("joint_captain_vice_expectation");
  });

  it("explains the bench order disagreement by autosub utility, not raw points", () => {
    const benchOrder = comparison.disagreements.find((item) => item.topic === "bench_order")!;
    expect(benchOrder.cause).toBe("autosub_utility_ordering");
    expect(benchOrder.evidence).toContain("appearance probability");
  });

  it("explains the Evanilson gap by his expected minutes", () => {
    const evanilson = comparison.disagreements.find(
      (item) => item.topic === "player_projection" && item.authoritative.includes("Evanilson")
    )!;
    expect(evanilson.cause).toBe("minutes_probability_shrink");
    expect(evanilson.evidence).toContain("70.7");
  });

  it("explains the Bench Boost gap by bench composition and minutes weighting", () => {
    const benchTotal = comparison.disagreements.find((item) => item.topic === "totals")!;
    expect(benchTotal.cause).toBe("bench_composition_and_minutes_shrink");
  });

  it("flags a starting XI member the app does not start", () => {
    const xi = comparison.disagreements.filter((item) => item.topic === "starting_xi");
    expect(xi.map((item) => item.authoritative).join(" ")).toContain("Bogle");
    expect(causes).toContain("selection_by_decision_expected_points");
  });

  it("says so when the two plans agree", () => {
    const clean: MessagePlan = {
      gameweek: 18,
      captain: "Haaland",
      vice_captain: "De Cuyper",
      transfer: "HOLD",
      chip: "BENCH_BOOST",
      expected_points: { Haaland: 6.4 },
      bench_points: 9.5,
    };
    const result = comparePlans(clean, plan());
    expect(result.disagreements).toEqual([]);
    expect(result.summary).toContain("matches");
  });

  it("never edits the authoritative plan", () => {
    const before = JSON.stringify(plan());
    comparePlans(gw18Message, plan());
    expect(JSON.stringify(plan())).toBe(before);
  });
});
