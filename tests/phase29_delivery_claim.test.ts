import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import { app } from "../server";
import { MemoryHistoryStore, setHistoryStore, type StoredPlanRow } from "../services/history_store";
import { INTERNAL_KEY_HEADER, resetRateLimiters } from "../services/internal_auth";

/**
 * Phase 1.3 — atomic delivery claim.
 *
 * The store-level tests run against the in-memory store; the concurrency test
 * runs against the real Express app over HTTP. Nothing here reaches a database
 * or a messaging provider.
 */

let server: http.Server;
let baseUrl = "";
let store: MemoryHistoryStore;
const SECRET = "test-internal-secret-value-5678";

function planRow(hash: string): StoredPlanRow {
  return {
    team_id: 4107702,
    gameweek: 18,
    deadline: "2026-12-29T18:00:00Z",
    generated_at: "2026-12-28T20:00:00.000Z",
    engine_version: "test",
    model_version: "snap_gw18_cutoff17",
    plan_hash: hash,
    plan: { gameweek: 18 },
  };
}

async function post(path: string, body: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", [INTERNAL_KEY_HEADER]: SECRET },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const key = "4107702:GW18:hash-a:app_chat";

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

beforeEach(async () => {
  store = new MemoryHistoryStore();
  await store.savePlan(planRow("hash-a"));
  setHistoryStore(store);
  process.env.INTERNAL_API_SECRET = SECRET;
  resetRateLimiters();
});

afterEach(() => {
  delete process.env.INTERNAL_API_SECRET;
  resetRateLimiters();
});

describe("claiming a delivery", () => {
  it("gives the claim to exactly one of five simultaneous senders", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => store.claimDelivery({ idempotency_key: key, team_id: 4107702, gameweek: 18, channel: "app_chat" }))
    );
    expect(results.filter((result) => result.claimed)).toHaveLength(1);
    expect(results.filter((result) => !result.claimed).every((result) => result.state === "sending")).toBe(true);
  });

  it("lets exactly one of five HTTP senders claim, and tells the rest it is in progress", async () => {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => post("/api/gameweek-plan/delivery/claim", { team_id: 4107702, gameweek: 18, channel: "app_chat" }))
    );
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 423)).toHaveLength(4);
    expect(responses.filter((response) => response.body.claimed === true)).toHaveLength(1);
    expect(store.messages).toHaveLength(1);
  });

  it("records a successful delivery and then refuses to claim it again", async () => {
    const claim = await store.claimDelivery({ idempotency_key: key, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    expect(claim.claimed).toBe(true);

    const completed = await store.completeDelivery({ idempotency_key: key, claim_token: claim.claim_token, state: "sent" });
    expect(completed).toEqual({ updated: true, state: "sent" });

    const second = await store.claimDelivery({ idempotency_key: key, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    expect(second.claimed).toBe(false);
    expect(second.state).toBe("sent");
    expect(store.messages).toHaveLength(1);
    expect(store.messages[0].state).toBe("sent");
  });

  it("will not let a sender that does not own the claim complete it", async () => {
    const claim = await store.claimDelivery({ idempotency_key: key, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    const stolen = await store.completeDelivery({
      idempotency_key: key,
      claim_token: "some-other-token",
      state: "sent",
    });
    expect(stolen.updated).toBe(false);
    expect(stolen.state).toBe("sending");

    const owned = await store.completeDelivery({ idempotency_key: key, claim_token: claim.claim_token, state: "sent" });
    expect(owned.updated).toBe(true);
  });

  it("makes a failed delivery retryable", async () => {
    const first = await store.claimDelivery({ idempotency_key: key, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    await store.completeDelivery({ idempotency_key: key, claim_token: first.claim_token, state: "failed", detail: "channel timeout" });
    expect(store.messages[0].state).toBe("failed");

    const retry = await store.claimDelivery({ idempotency_key: key, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    expect(retry.claimed).toBe(true);
    expect(retry.claim_token).not.toBe(first.claim_token);

    const done = await store.completeDelivery({ idempotency_key: key, claim_token: retry.claim_token, state: "sent" });
    expect(done).toEqual({ updated: true, state: "sent" });
    expect(store.messages).toHaveLength(1);
    expect(store.messages[0].state).toBe("sent");
    expect(store.messages[0].attempt_count).toBe(2);
  });

  it("frees a stale claim after its lease expires", async () => {
    const first = await store.claimDelivery({
      idempotency_key: key,
      team_id: 4107702,
      gameweek: 18,
      channel: "app_chat",
      lease_seconds: 0.02,
    });
    expect(first.claimed).toBe(true);

    const blocked = await store.claimDelivery({ idempotency_key: key, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    expect(blocked.claimed).toBe(false);
    expect(blocked.retry_after_seconds).toBeGreaterThan(0);

    await new Promise((resolve) => setTimeout(resolve, 40));
    const recovered = await store.claimDelivery({ idempotency_key: key, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    expect(recovered.claimed).toBe(true);
    expect(recovered.claim_token).not.toBe(first.claim_token);
  });

  it("recovers after a sender crashes between sending and recording success", async () => {
    // The crash: a claim is taken, the message goes out, and the process dies
    // before completeDelivery runs. The row stays 'sending' until the lease.
    await store.claimDelivery({
      idempotency_key: key,
      team_id: 4107702,
      gameweek: 18,
      channel: "app_chat",
      lease_seconds: 0.02,
    });
    expect(store.messages[0].state).toBe("sending");
    expect(store.messages[0].lease_expires_at).toBeTruthy();

    await new Promise((resolve) => setTimeout(resolve, 40));
    const recovered = await store.claimDelivery({ idempotency_key: key, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    expect(recovered.claimed).toBe(true);
    await store.completeDelivery({ idempotency_key: key, claim_token: recovered.claim_token, state: "sent" });

    expect(store.messages).toHaveLength(1);
    expect(store.messages[0].state).toBe("sent");
    // The crash is why external delivery is at-least-once, not exactly-once:
    // the recovered sender cannot know the first send reached the user.
    expect(store.messages[0].attempt_count).toBe(2);
  });

  it("treats a new plan hash as a new message, and the same hash as the same one", async () => {
    const firstKey = "4107702:GW18:hash-a:app_chat";
    const secondKey = "4107702:GW18:hash-b:app_chat";

    const a = await store.claimDelivery({ idempotency_key: firstKey, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    await store.completeDelivery({ idempotency_key: firstKey, claim_token: a.claim_token, state: "sent" });

    const again = await store.claimDelivery({ idempotency_key: firstKey, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    expect(again.claimed).toBe(false);

    const b = await store.claimDelivery({ idempotency_key: secondKey, team_id: 4107702, gameweek: 18, channel: "app_chat" });
    expect(b.claimed).toBe(true);
    await store.completeDelivery({ idempotency_key: secondKey, claim_token: b.claim_token, state: "sent" });

    expect(store.messages).toHaveLength(2);
  });

  it("completes over HTTP and reports the state", async () => {
    const claim = await post("/api/gameweek-plan/delivery/claim", { team_id: 4107702, gameweek: 18, channel: "app_chat" });
    expect(claim.status).toBe(200);
    const done = await post("/api/gameweek-plan/delivery/complete", {
      idempotency_key: claim.body.idempotency_key,
      claim_token: claim.body.claim_token,
      state: "sent",
    });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ updated: true, state: "sent" });

    const again = await post("/api/gameweek-plan/delivery/claim", { team_id: 4107702, gameweek: 18, channel: "app_chat" });
    expect(again.status).toBe(409);
    expect(again.body.state).toBe("sent");
  });

  it("requires the internal key on both delivery routes", async () => {
    for (const path of ["/api/gameweek-plan/delivery/claim", "/api/gameweek-plan/delivery/complete"]) {
      const res = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ team_id: 4107702, gameweek: 18, idempotency_key: key, state: "sent" }),
      });
      expect(res.status).toBe(401);
    }
    expect(store.messages).toHaveLength(0);
  });
});
