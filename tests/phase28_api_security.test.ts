import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { app } from "../server";
import { MemoryHistoryStore, setHistoryStore } from "../services/history_store";
import { INTERNAL_KEY_HEADER, resetRateLimiters } from "../services/internal_auth";

/**
 * Phase 1.2 — the internal write routes and the read route.
 *
 * These tests boot the real Express app on an ephemeral port and point it at an
 * in-memory store, so nothing here can reach a real database.
 */

let server: http.Server;
let baseUrl = "";
let store: MemoryHistoryStore;
const SECRET = "test-internal-secret-value-1234";

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  store = new MemoryHistoryStore();
  setHistoryStore(store);
  process.env.INTERNAL_API_SECRET = SECRET;
  resetRateLimiters();
});

afterEach(() => {
  delete process.env.INTERNAL_API_SECRET;
  resetRateLimiters();
});

describe("internal write routes are closed by default", () => {
  it("rejects a POST with no internal key", async () => {
    const res = await post("/api/gameweek-plan/message-log", { team_id: 4107702, gameweek: 18 });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("unauthorized");
    expect(store.messages).toHaveLength(0);
  });

  it("rejects a POST with the wrong internal key", async () => {
    const res = await post(
      "/api/gameweek-plan/message-log",
      { team_id: 4107702, gameweek: 18 },
      { [INTERNAL_KEY_HEADER]: "not-the-secret-at-all" }
    );
    expect(res.status).toBe(401);
    expect(store.messages).toHaveLength(0);
  });

  it("rejects the verify route the same way", async () => {
    const res = await post("/api/gameweek-plan/verify", { team_id: 4107702, message_plan: { gameweek: 18 } });
    expect(res.status).toBe(401);
  });

  it("fails closed when no secret is configured, instead of opening the route", async () => {
    delete process.env.INTERNAL_API_SECRET;
    const res = await post("/api/gameweek-plan/message-log", { team_id: 4107702, gameweek: 18 });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("internal_api_not_configured");
  });

  it("accepts an authorised POST and records the delivery", async () => {
    const res = await post(
      "/api/gameweek-plan/message-log",
      { team_id: 4107702, gameweek: 18, channel: "app_chat" },
      { [INTERNAL_KEY_HEADER]: SECRET }
    );
    expect(res.status).toBe(200);
    expect(res.body.duplicate).toBe(false);
    expect(store.messages).toHaveLength(1);
  });

  it("rate limits a caller that keeps trying without the key", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 34; i += 1) {
      const res = await post("/api/gameweek-plan/message-log", { team_id: 4107702, gameweek: 18 });
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
    expect(statuses.filter((status) => status === 401).length).toBeLessThan(34);
  });
});

describe("reading a plan never writes", () => {
  it("does not create a snapshot or a data-source row on repeated GETs", async () => {
    const first = await fetch(`${baseUrl}/api/gameweek-plan?team_id=4107702`);
    const second = await fetch(`${baseUrl}/api/gameweek-plan?team_id=4107702`);
    // The status may be 200 (live data reachable) or 503 (no upstream and no
    // saved plan). Either way, a read must not write.
    expect([200, 503]).toContain(first.status);
    expect(second.status).toBe(first.status);
    expect(store.plans).toHaveLength(0);
    expect(store.dataSources).toHaveLength(0);
  }, 120_000);

  it("rejects a read with no team id and still writes nothing", async () => {
    const res = await fetch(`${baseUrl}/api/gameweek-plan`);
    expect(res.status).toBe(400);
    expect(store.plans).toHaveLength(0);
  });
});

describe("message delivery retries", () => {
  const key = { [INTERNAL_KEY_HEADER]: SECRET };

  it("lets a failed send be retried and records the success", async () => {
    const failed = await post(
      "/api/gameweek-plan/message-log",
      { team_id: 4107702, gameweek: 18, channel: "app_chat", status: "failed", detail: "channel timeout" },
      key
    );
    expect(failed.status).toBe(200);
    expect(failed.body.duplicate).toBe(false);

    const retried = await post(
      "/api/gameweek-plan/message-log",
      { team_id: 4107702, gameweek: 18, channel: "app_chat", status: "sent" },
      key
    );
    expect(retried.status).toBe(200);
    expect(retried.body.duplicate).toBe(false);
    expect(store.messages).toHaveLength(1);
    expect(store.messages[0].status).toBe("sent");
  });

  it("refuses to send the same message twice", async () => {
    const first = await post("/api/gameweek-plan/message-log", { team_id: 4107702, gameweek: 18, channel: "app_chat" }, key);
    const second = await post("/api/gameweek-plan/message-log", { team_id: 4107702, gameweek: 18, channel: "app_chat" }, key);
    expect(first.body.duplicate).toBe(false);
    expect(second.body.duplicate).toBe(true);
    expect(store.messages).toHaveLength(1);
  });
});
