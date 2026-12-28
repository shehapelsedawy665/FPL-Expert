import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileHistoryStore,
  MemoryHistoryStore,
  planHash,
  stableStringify,
  type StoredPlanRow,
} from "../services/history_store";

function row(overrides: Partial<StoredPlanRow> = {}): StoredPlanRow {
  return {
    team_id: 4107702,
    gameweek: 18,
    deadline: "2026-12-29T18:00:00Z",
    generated_at: "2026-12-28T20:00:00.000Z",
    engine_version: "test-engine",
    model_version: "snap_gw18_cutoff17",
    plan_hash: "abc123",
    plan: { gameweek: 18, captain: { web_name: "Haaland" } },
    ...overrides,
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fpl-history-"));
  tempDirs.push(dir);
  return dir;
}

describe("plan hashing", () => {
  it("is stable when the same object is written in a different key order", () => {
    const a = { gameweek: 18, captain: "Haaland", players: [{ id: 1, xp: 2 }] };
    const b = { players: [{ xp: 2, id: 1 }], captain: "Haaland", gameweek: 18 };
    expect(stableStringify(a)).toBe(stableStringify(b));
    expect(planHash(a)).toBe(planHash(b));
  });

  it("changes when a number changes", () => {
    expect(planHash({ xp: 2 })).not.toBe(planHash({ xp: 2.01 }));
  });
});

describe("memory history store", () => {
  it("keeps one row per identical plan and reports the duplicate", async () => {
    const store = new MemoryHistoryStore();
    const first = await store.savePlan(row());
    const second = await store.savePlan(row());
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(store.plans).toHaveLength(1);
  });

  it("keeps a new row when the plan changes, and returns the newest as last known good", async () => {
    const store = new MemoryHistoryStore();
    await store.savePlan(row({ plan_hash: "old", generated_at: "2026-12-28T18:00:00.000Z" }));
    await store.savePlan(row({ plan_hash: "new", generated_at: "2026-12-28T21:00:00.000Z" }));
    const latest = await store.latestPlan(4107702);
    expect(latest?.plan_hash).toBe("new");
    expect(store.plans).toHaveLength(2);
  });

  it("filters by gameweek and returns null when nothing is saved", async () => {
    const store = new MemoryHistoryStore();
    await store.savePlan(row({ gameweek: 17, plan_hash: "gw17" }));
    expect((await store.latestPlan(4107702, 18))).toBeNull();
    expect((await store.latestPlan(999, 17))).toBeNull();
  });

  it("records a message once and refuses the second send of the same plan", async () => {
    const store = new MemoryHistoryStore();
    const first = await store.recordMessage({
      idempotency_key: "4107702:GW18:abc123:app_chat",
      team_id: 4107702,
      gameweek: 18,
      channel: "app_chat",
    });
    const second = await store.recordMessage({
      idempotency_key: "4107702:GW18:abc123:app_chat",
      team_id: 4107702,
      gameweek: 18,
      channel: "app_chat",
    });
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
  });
});

describe("file history store", () => {
  it("writes a plan to disk and reads it back as the last known good", async () => {
    const dir = await tempDir();
    const store = new FileHistoryStore(dir);
    const saved = await store.savePlan(row());
    expect(saved.inserted).toBe(true);
    const latest = await store.latestPlan(4107702);
    expect(latest?.plan_hash).toBe("abc123");
    expect(latest?.plan).toMatchObject({ gameweek: 18 });
  });

  it("does not write the same plan twice", async () => {
    const dir = await tempDir();
    const store = new FileHistoryStore(dir);
    await store.savePlan(row());
    const second = await store.savePlan(row());
    expect(second.inserted).toBe(false);
    const files = (await fs.readdir(dir)).filter((name) => name.startsWith("plan-"));
    expect(files).toHaveLength(1);
  });

  it("survives a corrupt plan file instead of failing the request", async () => {
    const dir = await tempDir();
    const store = new FileHistoryStore(dir);
    await store.savePlan(row());
    await fs.writeFile(path.join(dir, "plan-4107702-gw18-broken.json"), "{not json", "utf8");
    const latest = await store.latestPlan(4107702);
    expect(latest?.plan_hash).toBe("abc123");
  });

  it("keeps the message log on disk and blocks a duplicate", async () => {
    const dir = await tempDir();
    const store = new FileHistoryStore(dir);
    const first = await store.recordMessage({
      idempotency_key: "k1",
      team_id: 1,
      gameweek: 18,
      channel: "app_chat",
    });
    const reopened = new FileHistoryStore(dir);
    const second = await reopened.recordMessage({
      idempotency_key: "k1",
      team_id: 1,
      gameweek: 18,
      channel: "app_chat",
    });
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
  });

  it("records data source timestamps", async () => {
    const dir = await tempDir();
    const store = new FileHistoryStore(dir);
    await store.recordDataSource({ source: "fpl_bootstrap", fetched_at: "2026-12-28T20:00:00.000Z", gameweek: 18 });
    const raw = JSON.parse(await fs.readFile(path.join(dir, "data-sources.json"), "utf8"));
    expect(raw).toHaveLength(1);
    expect(raw[0].source).toBe("fpl_bootstrap");
  });
});
