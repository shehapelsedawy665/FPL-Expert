import { promises as fs } from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { MemoryHistoryStore, planHash, type StoredPlanRow } from "../services/history_store";
import { buildGameweekPlan, planIdentity } from "../services/gameweek_plan";

function planRow(overrides: Partial<StoredPlanRow> = {}): StoredPlanRow {
  return {
    team_id: 4107702,
    gameweek: 18,
    deadline: "2026-12-29T18:00:00Z",
    generated_at: "2026-12-28T20:00:00.000Z",
    engine_version: "test-engine",
    model_version: "snap_gw18_cutoff17",
    plan_hash: "hash-a",
    plan: { gameweek: 18, captain: { web_name: "Haaland" } },
    ...overrides,
  };
}

function samplePlan(fetchedAt: string) {
  return buildGameweekPlan({
    team_id: 4107702,
    gameweek: 18,
    deadline: "2026-12-29T18:00:00Z",
    generated_at: "2026-12-28T20:00:00.000Z",
    snapshot: { snapshot_id: "snap_gw18_cutoff17", prediction_gameweek: 18, snapshot_created_at: fetchedAt },
    fetched_at: fetchedAt,
    analysis: {
      decision_engine: {
        snapshot_id: "snap_gw18_cutoff17",
        starting_xi: [
          { id: 1, web_name: "K", element_type: 1, position_short_name: "GKP", decision_expected_points: 4 },
          { id: 2, web_name: "D1", element_type: 2, position_short_name: "DEF", decision_expected_points: 4 },
          { id: 3, web_name: "D2", element_type: 2, position_short_name: "DEF", decision_expected_points: 4 },
          { id: 4, web_name: "D3", element_type: 2, position_short_name: "DEF", decision_expected_points: 4 },
          { id: 5, web_name: "M1", element_type: 3, position_short_name: "MID", decision_expected_points: 4 },
          { id: 6, web_name: "M2", element_type: 3, position_short_name: "MID", decision_expected_points: 4 },
          { id: 7, web_name: "M3", element_type: 3, position_short_name: "MID", decision_expected_points: 4 },
          { id: 8, web_name: "M4", element_type: 3, position_short_name: "MID", decision_expected_points: 4 },
          { id: 9, web_name: "F1", element_type: 4, position_short_name: "FWD", decision_expected_points: 5 },
          { id: 10, web_name: "F2", element_type: 4, position_short_name: "FWD", decision_expected_points: 4 },
          { id: 11, web_name: "F3", element_type: 4, position_short_name: "FWD", decision_expected_points: 4 },
        ],
        starting_xi_total_xpts: 45,
        bench_goalkeeper: { id: 12, web_name: "GK2", element_type: 1, position_short_name: "GKP", decision_expected_points: 0 },
        ordered_outfield_bench: [
          { id: 13, web_name: "B1", element_type: 3, position_short_name: "MID", decision_expected_points: 3 },
          { id: 14, web_name: "B2", element_type: 2, position_short_name: "DEF", decision_expected_points: 2 },
          { id: 15, web_name: "B3", element_type: 2, position_short_name: "DEF", decision_expected_points: 2 },
        ],
        captain: { id: 9, web_name: "F1", element_type: 4, position_short_name: "FWD", decision_expected_points: 5 },
        vice_captain: { id: 2, web_name: "D1", element_type: 2, position_short_name: "DEF", decision_expected_points: 4 },
        recommended_formation_label: "3-4-3",
        formation_margin: 1,
        captaincy_margin: 0.5,
        runner_up_bench_utility_margin: 0.5,
      },
    },
    transfer_result: { recommendation: "HOLD", horizon: 5, recommended_plan: { net_gain: 0, hit_cost: 0 } },
    chip_report: { recommendations: [] },
  });
}

describe("snapshot identity", () => {
  it("does not change when only the fetch timestamp changes", () => {
    const a = samplePlan("2026-12-28T19:55:00.000Z");
    const b = samplePlan("2026-12-28T20:25:00.000Z");
    expect(planHash(planIdentity(a))).toBe(planHash(planIdentity(b)));
  });

  it("changes when a decision changes", () => {
    const a = samplePlan("2026-12-28T19:55:00.000Z");
    const changed = { ...a, formation: "4-4-2" };
    expect(planHash(planIdentity(a))).not.toBe(planHash(planIdentity(changed)));
  });
});

describe("snapshot history", () => {
  it("keeps an older snapshot when a newer one arrives for the same gameweek", async () => {
    const store = new MemoryHistoryStore();
    await store.savePlan(planRow({ plan_hash: "older", generated_at: "2026-12-28T18:00:00.000Z" }));
    await store.savePlan(planRow({ plan_hash: "newer", generated_at: "2026-12-28T21:00:00.000Z" }));
    expect(store.plans).toHaveLength(2);
    expect(store.plans.map((row) => row.plan_hash)).toContain("older");
    expect((await store.latestPlan(4107702, 18))?.plan_hash).toBe("newer");
  });

  it("does not duplicate an identical snapshot", async () => {
    const store = new MemoryHistoryStore();
    const first = await store.savePlan(planRow());
    const second = await store.savePlan(planRow());
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(store.plans).toHaveLength(1);
  });
});

describe("concurrent delivery attempts", () => {
  it("lets exactly one of five simultaneous attempts record a send", async () => {
    const store = new MemoryHistoryStore();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        store.recordMessage({
          idempotency_key: "4107702:GW18:hash-a:app_chat",
          team_id: 4107702,
          gameweek: 18,
          channel: "app_chat",
        })
      )
    );
    expect(results.filter((result) => result.duplicate === false)).toHaveLength(1);
    expect(store.messages).toHaveLength(1);
  });
});

describe("database constraints in the migrations", () => {
  const read = async (file: string) => fs.readFile(path.join(process.cwd(), "migrations", file), "utf8");

  it("refuses UPDATE and DELETE on gameweek_plans", async () => {
    const sql = await read("002_phase1_2_snapshot_integrity.sql");
    expect(sql).toMatch(/BEFORE UPDATE ON gameweek_plans/);
    expect(sql).toMatch(/BEFORE DELETE ON gameweek_plans/);
    expect(sql).toMatch(/reject_plan_mutation/);
  });

  it("no longer lets a plan delete take its predictions with it", async () => {
    const sql = await read("002_phase1_2_snapshot_integrity.sql");
    expect(sql).not.toMatch(/REFERENCES gameweek_plans\(id\) ON DELETE CASCADE/);
    expect((sql.match(/ON DELETE RESTRICT/g) || []).length).toBeGreaterThanOrEqual(4);
  });

  it("keeps player predictions immutable", async () => {
    const sql = await read("001_phase1_history.sql");
    expect(sql).toMatch(/BEFORE UPDATE ON player_predictions/);
    expect(sql).toMatch(/append-only/);
  });

  it("drops the never-written approval flag and defines latest as a query", async () => {
    const sql = await read("002_phase1_2_snapshot_integrity.sql");
    expect(sql).toMatch(/DROP COLUMN IF EXISTS is_last_known_good/);
    expect(sql).toMatch(/CREATE OR REPLACE VIEW latest_gameweek_plans/);
  });

  it("supports delivery retries in the message log", async () => {
    const sql = await read("002_phase1_2_snapshot_integrity.sql");
    expect(sql).toMatch(/attempt_count/);
    expect(sql).toMatch(/last_attempt_at/);
  });
});
