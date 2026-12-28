/**
 * Phase 1 history store.
 *
 * One interface, three implementations:
 *   - PostgresHistoryStore: the production store, used when DATABASE_URL is set
 *     (his free Neon project, a separate database).
 *   - FileHistoryStore: append-only JSON files on disk, used when there is no
 *     DATABASE_URL. Same records, same guarantees, so the app keeps working
 *     (and keeps history) on a free host with no database attached.
 *   - MemoryHistoryStore: for tests.
 *
 * The store never updates a prediction. A new plan is a new row with its own
 * hash; the newest row for a team is the last known good plan.
 */

import { promises as fs } from "fs";
import * as path from "path";
import * as crypto from "crypto";

export interface StoredPlanRow {
  id?: string;
  team_id: number;
  gameweek: number;
  deadline: string | null;
  generated_at: string;
  engine_version: string;
  model_version: string;
  plan_hash: string;
  plan: Record<string, any>;
}

export interface MessageDeliveryRow {
  idempotency_key: string;
  team_id: number;
  gameweek: number;
  channel: string;
  plan_id?: string | null;
  status?: string;
  detail?: string | null;
  state?: DeliveryState;
  claim_token?: string | null;
  lease_expires_at?: string | null;
  attempt_count?: number;
}

/** Delivery states for the atomic claim (Phase 1.3). */
export type DeliveryState = "pending" | "sending" | "sent" | "failed";

export interface DeliveryClaimRow {
  idempotency_key: string;
  team_id: number;
  gameweek: number;
  channel: string;
  plan_id?: string | null;
  detail?: string | null;
  /** How long a claim stays owned before another sender may take it over. */
  lease_seconds?: number;
}

export interface ClaimResult {
  claimed: boolean;
  state: DeliveryState;
  claim_token: string | null;
  retry_after_seconds: number;
}

export interface CompleteResult {
  updated: boolean;
  state: DeliveryState;
}

export const DEFAULT_DELIVERY_LEASE_SECONDS = 120;

export function deliveryLeaseSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.DELIVERY_LEASE_SECONDS);
  if (!Number.isFinite(raw) || raw < 10) return DEFAULT_DELIVERY_LEASE_SECONDS;
  return Math.min(3600, Math.floor(raw));
}

export interface DataSourceRow {
  source: string;
  fetched_at: string;
  gameweek?: number | null;
  payload_hash?: string | null;
  status?: string;
  detail?: string | null;
}

export interface HistoryStore {
  readonly kind: "postgres" | "file" | "memory";
  init(): Promise<void>;
  savePlan(row: StoredPlanRow): Promise<{ id: string; inserted: boolean }>;
  latestPlan(teamId: number, gameweek?: number | null): Promise<StoredPlanRow | null>;
  recordMessage(row: MessageDeliveryRow): Promise<{ duplicate: boolean; id: string }>;
  /** Atomically take ownership of one delivery before anything is sent. */
  claimDelivery(row: DeliveryClaimRow): Promise<ClaimResult>;
  /** Record the outcome of a claim. Only the owner may complete it. */
  completeDelivery(args: {
    idempotency_key: string;
    claim_token?: string | null;
    state: "sent" | "failed";
    detail?: string | null;
  }): Promise<CompleteResult>;
  recordDataSource(row: DataSourceRow): Promise<void>;
  close(): Promise<void>;
}

/** Stable hash of a plan, so the same plan saved twice is one row. */
export function planHash(plan: unknown): string {
  return crypto.createHash("sha256").update(stableStringify(plan)).digest("hex").slice(0, 32);
}

export function stableStringify(value: any): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

// ---------------------------------------------------------------------------
// In-memory store (tests, and a last resort if the disk is read-only)
// ---------------------------------------------------------------------------
export class MemoryHistoryStore implements HistoryStore {
  readonly kind = "memory" as const;
  plans: StoredPlanRow[] = [];
  messages: MessageDeliveryRow[] = [];
  dataSources: DataSourceRow[] = [];
  private counter = 0;

  async init(): Promise<void> {}

  async savePlan(row: StoredPlanRow): Promise<{ id: string; inserted: boolean }> {
    const existing = this.plans.find(
      (item) => item.team_id === row.team_id && item.gameweek === row.gameweek && item.plan_hash === row.plan_hash
    );
    if (existing) return { id: String(existing.id), inserted: false };
    const id = `mem-${++this.counter}`;
    this.plans.push({ ...row, id });
    return { id, inserted: true };
  }

  async latestPlan(teamId: number, gameweek?: number | null): Promise<StoredPlanRow | null> {
    const rows = this.plans
      .filter((row) => row.team_id === teamId && (gameweek == null || row.gameweek === gameweek))
      .sort((a, b) => Date.parse(b.generated_at) - Date.parse(a.generated_at));
    return rows[0] || null;
  }

  async claimDelivery(row: DeliveryClaimRow): Promise<ClaimResult> {
    const now = Date.now();
    const leaseMs = (row.lease_seconds ?? DEFAULT_DELIVERY_LEASE_SECONDS) * 1000;
    const existing = this.messages.find((item) => item.idempotency_key === row.idempotency_key);

    if (!existing) {
      const claimToken = `mem-claim-${++this.counter}`;
      this.messages.push({
        idempotency_key: row.idempotency_key,
        team_id: row.team_id,
        gameweek: row.gameweek,
        channel: row.channel,
        plan_id: row.plan_id ?? null,
        status: "sending",
        state: "sending",
        claim_token: claimToken,
        lease_expires_at: new Date(now + leaseMs).toISOString(),
        attempt_count: 1,
      });
      return { claimed: true, state: "sending", claim_token: claimToken, retry_after_seconds: 0 };
    }

    const state = (existing.state || (existing.status === "sent" ? "sent" : existing.status === "failed" ? "failed" : "pending")) as DeliveryState;
    if (state === "sent") return { claimed: false, state: "sent", claim_token: null, retry_after_seconds: 0 };

    const leaseExpiry = existing.lease_expires_at ? Date.parse(existing.lease_expires_at) : 0;
    if (state === "sending" && leaseExpiry > now) {
      return {
        claimed: false,
        state: "sending",
        claim_token: null,
        retry_after_seconds: Math.max(1, Math.ceil((leaseExpiry - now) / 1000)),
      };
    }

    const claimToken = `mem-claim-${++this.counter}`;
    existing.state = "sending";
    existing.status = "sending";
    existing.claim_token = claimToken;
    existing.lease_expires_at = new Date(now + leaseMs).toISOString();
    existing.attempt_count = (existing.attempt_count || 1) + 1;
    return { claimed: true, state: "sending", claim_token: claimToken, retry_after_seconds: 0 };
  }

  async completeDelivery(args: {
    idempotency_key: string;
    claim_token?: string | null;
    state: "sent" | "failed";
    detail?: string | null;
  }): Promise<CompleteResult> {
    const existing = this.messages.find((item) => item.idempotency_key === args.idempotency_key);
    if (!existing) return { updated: false, state: "failed" };
    const state = (existing.state || "pending") as DeliveryState;
    if (state === "sent") return { updated: false, state: "sent" };
    if (state !== "sending") return { updated: false, state };
    if (args.claim_token && existing.claim_token && args.claim_token !== existing.claim_token) {
      return { updated: false, state };
    }
    existing.state = args.state;
    existing.status = args.state;
    existing.detail = args.detail ?? existing.detail ?? null;
    existing.lease_expires_at = null;
    return { updated: true, state: args.state };
  }

  async recordMessage(row: MessageDeliveryRow): Promise<{ duplicate: boolean; id: string }> {
    const existing = this.messages.find((item) => item.idempotency_key === row.idempotency_key);
    if (existing) {
      // Only a recorded send blocks a resend. A failed attempt stays retryable.
      if (existing.status === "sent") return { duplicate: true, id: existing.idempotency_key };
      existing.status = row.status || "sent";
      existing.detail = row.detail || null;
      return { duplicate: false, id: existing.idempotency_key };
    }
    this.messages.push({ status: "sent", ...row });
    return { duplicate: false, id: row.idempotency_key };
  }

  async recordDataSource(row: DataSourceRow): Promise<void> {
    this.dataSources.push(row);
  }

  async close(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// File store
// ---------------------------------------------------------------------------
export class FileHistoryStore implements HistoryStore {
  readonly kind = "file" as const;
  private ready = false;

  constructor(private readonly dir: string = process.env.FPL_HISTORY_DIR || path.join(process.cwd(), "data", "history")) {}

  async init(): Promise<void> {
    if (this.ready) return;
    await fs.mkdir(this.dir, { recursive: true });
    this.ready = true;
  }

  private planFile(row: StoredPlanRow): string {
    return path.join(this.dir, `plan-${row.team_id}-gw${row.gameweek}-${row.plan_hash}.json`);
  }

  async savePlan(row: StoredPlanRow): Promise<{ id: string; inserted: boolean }> {
    await this.init();
    const file = this.planFile(row);
    try {
      await fs.access(file);
      return { id: path.basename(file, ".json"), inserted: false };
    } catch {
      // Not there yet: write it.
    }
    const id = path.basename(file, ".json");
    await writeAtomic(file, JSON.stringify({ ...row, id }, null, 2));
    return { id, inserted: true };
  }

  async latestPlan(teamId: number, gameweek?: number | null): Promise<StoredPlanRow | null> {
    await this.init();
    const entries = await fs.readdir(this.dir).catch(() => [] as string[]);
    const candidates: StoredPlanRow[] = [];
    for (const name of entries) {
      if (!name.startsWith(`plan-${teamId}-`) || !name.endsWith(".json")) continue;
      if (gameweek != null && !name.startsWith(`plan-${teamId}-gw${gameweek}-`)) continue;
      try {
        candidates.push(JSON.parse(await fs.readFile(path.join(this.dir, name), "utf8")));
      } catch {
        // A half-written file is not a plan: skip it rather than fail the request.
      }
    }
    candidates.sort((a, b) => Date.parse(b.generated_at) - Date.parse(a.generated_at));
    return candidates[0] || null;
  }

  private async readDeliveries(file: string): Promise<MessageDeliveryRow[]> {
    try {
      return JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      return [];
    }
  }

  async claimDelivery(row: DeliveryClaimRow): Promise<ClaimResult> {
    await this.init();
    const file = path.join(this.dir, "message-deliveries.json");
    const entries = await this.readDeliveries(file);
    const now = Date.now();
    const leaseMs = (row.lease_seconds ?? DEFAULT_DELIVERY_LEASE_SECONDS) * 1000;
    const index = entries.findIndex((item) => item.idempotency_key === row.idempotency_key);

    if (index < 0) {
      const claimToken = `file-claim-${now.toString(36)}-${entries.length}`;
      entries.push({
        idempotency_key: row.idempotency_key,
        team_id: row.team_id,
        gameweek: row.gameweek,
        channel: row.channel,
        plan_id: row.plan_id ?? null,
        status: "sending",
        state: "sending",
        claim_token: claimToken,
        lease_expires_at: new Date(now + leaseMs).toISOString(),
        attempt_count: 1,
      });
      await writeAtomic(file, JSON.stringify(entries, null, 2));
      return { claimed: true, state: "sending", claim_token: claimToken, retry_after_seconds: 0 };
    }

    const existing = entries[index];
    const state = (existing.state || (existing.status === "sent" ? "sent" : existing.status === "failed" ? "failed" : "pending")) as DeliveryState;
    if (state === "sent") return { claimed: false, state: "sent", claim_token: null, retry_after_seconds: 0 };

    const leaseExpiry = existing.lease_expires_at ? Date.parse(existing.lease_expires_at) : 0;
    if (state === "sending" && leaseExpiry > now) {
      return {
        claimed: false,
        state: "sending",
        claim_token: null,
        retry_after_seconds: Math.max(1, Math.ceil((leaseExpiry - now) / 1000)),
      };
    }

    const claimToken = `file-claim-${now.toString(36)}-${index}`;
    entries[index] = {
      ...existing,
      state: "sending",
      status: "sending",
      claim_token: claimToken,
      lease_expires_at: new Date(now + leaseMs).toISOString(),
      attempt_count: (existing.attempt_count || 1) + 1,
    };
    await writeAtomic(file, JSON.stringify(entries, null, 2));
    return { claimed: true, state: "sending", claim_token: claimToken, retry_after_seconds: 0 };
  }

  async completeDelivery(args: {
    idempotency_key: string;
    claim_token?: string | null;
    state: "sent" | "failed";
    detail?: string | null;
  }): Promise<CompleteResult> {
    await this.init();
    const file = path.join(this.dir, "message-deliveries.json");
    const entries = await this.readDeliveries(file);
    const index = entries.findIndex((item) => item.idempotency_key === args.idempotency_key);
    if (index < 0) return { updated: false, state: "failed" };
    const existing = entries[index];
    const state = (existing.state || "pending") as DeliveryState;
    if (state === "sent") return { updated: false, state: "sent" };
    if (state !== "sending") return { updated: false, state };
    if (args.claim_token && existing.claim_token && args.claim_token !== existing.claim_token) {
      return { updated: false, state };
    }
    entries[index] = {
      ...existing,
      state: args.state,
      status: args.state,
      detail: args.detail ?? existing.detail ?? null,
      lease_expires_at: null,
    };
    await writeAtomic(file, JSON.stringify(entries, null, 2));
    return { updated: true, state: args.state };
  }

  async recordMessage(row: MessageDeliveryRow): Promise<{ duplicate: boolean; id: string }> {
    await this.init();
    const file = path.join(this.dir, "message-deliveries.json");
    let entries: MessageDeliveryRow[] = [];
    try {
      entries = JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      entries = [];
    }
    if (entries.some((item) => item.idempotency_key === row.idempotency_key && item.status === "sent")) {
      return { duplicate: true, id: row.idempotency_key };
    }
    const existingIndex = entries.findIndex((item) => item.idempotency_key === row.idempotency_key);
    if (existingIndex >= 0) {
      // A failed attempt is retryable: keep the row, record the new outcome.
      entries[existingIndex] = {
        ...entries[existingIndex],
        status: row.status || "sent",
        detail: row.detail || null,
        plan_id: row.plan_id || entries[existingIndex].plan_id || null,
      };
      await writeAtomic(file, JSON.stringify(entries, null, 2));
      return { duplicate: false, id: row.idempotency_key };
    }
    entries.push({ status: "sent", ...row });
    await writeAtomic(file, JSON.stringify(entries, null, 2));
    return { duplicate: false, id: row.idempotency_key };
  }

  async recordDataSource(row: DataSourceRow): Promise<void> {
    await this.init();
    const file = path.join(this.dir, "data-sources.json");
    let entries: DataSourceRow[] = [];
    try {
      entries = JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      entries = [];
    }
    entries.push(row);
    await writeAtomic(file, JSON.stringify(entries.slice(-500), null, 2));
  }

  async close(): Promise<void> {}
}

async function writeAtomic(file: string, body: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, body, "utf8");
  await fs.rename(tmp, file);
}

// ---------------------------------------------------------------------------
// Postgres store
// ---------------------------------------------------------------------------
export class PostgresHistoryStore implements HistoryStore {
  readonly kind = "postgres" as const;
  private pool: any = null;

  constructor(private readonly connectionString: string) {}

  private requirePool(): any {
    if (this.pool) return this.pool;
    // Loaded lazily so the app runs without the driver when no database is set.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Pool } = require("pg");
    this.pool = new Pool({
      connectionString: this.connectionString,
      max: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ssl: /neon\.tech|sslmode=require/.test(this.connectionString) ? { rejectUnauthorized: false } : undefined,
    });
    return this.pool;
  }

  async init(): Promise<void> {
    const pool = this.requirePool();
    // Fail fast at boot rather than on the first request.
    const client = await pool.connect();
    try {
      await client.query("SELECT 1");
    } finally {
      client.release();
    }
  }

  async savePlan(row: StoredPlanRow): Promise<{ id: string; inserted: boolean }> {
    const pool = this.requirePool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        `INSERT INTO gameweek_plans
           (team_id, gameweek, deadline, generated_at, engine_version, model_version, plan_hash, plan)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (team_id, gameweek, plan_hash) DO NOTHING
         RETURNING id`,
        [
          row.team_id,
          row.gameweek,
          row.deadline,
          row.generated_at,
          row.engine_version,
          row.model_version,
          row.plan_hash,
          JSON.stringify(row.plan),
        ]
      );
      if (inserted.rowCount === 0) {
        const existing = await client.query(
          `SELECT id FROM gameweek_plans WHERE team_id=$1 AND gameweek=$2 AND plan_hash=$3`,
          [row.team_id, row.gameweek, row.plan_hash]
        );
        await client.query("ROLLBACK");
        return { id: String(existing.rows[0]?.id ?? ""), inserted: false };
      }
      const planId = inserted.rows[0].id;
      await this.insertNormalised(client, planId, row);
      await client.query("COMMIT");
      return { id: String(planId), inserted: true };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async insertNormalised(client: any, planId: number, row: StoredPlanRow): Promise<void> {
    const plan = row.plan || {};
    const players: any[] = Array.isArray(plan.starting_xi) ? plan.starting_xi : [];
    const bench: any[] = Array.isArray(plan.bench_order) ? plan.bench_order : [];

    for (const player of [...players, ...bench]) {
      await client.query(
        `INSERT INTO player_predictions
           (plan_id, team_id, gameweek, player_id, web_name, position, club_id, expected_points,
            expected_minutes, probability_start, probability_appearance, confidence, role, bench_order,
            is_captain, is_vice, warnings)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          planId,
          row.team_id,
          row.gameweek,
          player.player_id,
          player.web_name || null,
          player.position || null,
          player.club_id ?? null,
          player.expected_points ?? 0,
          player.expected_minutes ?? null,
          player.probability_start ?? null,
          player.probability_appearance ?? null,
          player.confidence ?? null,
          player.role || "starter",
          player.bench_order ?? null,
          Boolean(player.is_captain),
          Boolean(player.is_vice),
          JSON.stringify(player.warnings || []),
        ]
      );
    }

    if (plan.captain) {
      await client.query(
        `INSERT INTO captaincy_predictions
           (plan_id, team_id, gameweek, captain_id, captain_name, vice_id, vice_name,
            captain_expected_points, vice_expected_points, joint_expectation, runner_up_captain_id, margin, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          planId,
          row.team_id,
          row.gameweek,
          plan.captain.player_id,
          plan.captain.web_name || null,
          plan.vice_captain?.player_id ?? null,
          plan.vice_captain?.web_name ?? null,
          plan.captain.expected_points ?? null,
          plan.vice_captain?.expected_points ?? null,
          plan.confidence?.captaincy_joint_expectation ?? null,
          plan.confidence?.runner_up_captain_id ?? null,
          plan.confidence?.captaincy_margin ?? null,
          plan.captain.reason || null,
        ]
      );
    }

    if (plan.transfers) {
      const transfers = plan.transfers;
      await client.query(
        `INSERT INTO transfer_recommendations
           (plan_id, team_id, gameweek, decision, out_player_id, out_player_name, in_player_id,
            in_player_name, expected_gain, horizon, hit_cost, noise_threshold, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          planId,
          row.team_id,
          row.gameweek,
          transfers.decision || "HOLD",
          transfers.out?.player_id ?? null,
          transfers.out?.web_name ?? null,
          transfers.in?.player_id ?? null,
          transfers.in?.web_name ?? null,
          transfers.expected_gain ?? null,
          transfers.horizon ?? null,
          transfers.hit_cost ?? 0,
          transfers.noise_threshold ?? null,
          transfers.reason || null,
        ]
      );
    }

    const chips: any[] = Array.isArray(plan.chips) ? plan.chips : [];
    for (const chip of chips) {
      await client.query(
        `INSERT INTO chip_decisions
           (plan_id, team_id, gameweek, chip, decision, available, expires_after_gameweek, estimated_gain, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          planId,
          row.team_id,
          row.gameweek,
          chip.chip,
          chip.status || chip.decision || "SAVE",
          Boolean(chip.available),
          chip.expires_after_gameweek ?? null,
          chip.estimated_gain ?? null,
          chip.reason || null,
        ]
      );
    }
  }

  async latestPlan(teamId: number, gameweek?: number | null): Promise<StoredPlanRow | null> {
    const pool = this.requirePool();
    const params: any[] = [teamId];
    let sql = `SELECT id, team_id, gameweek, deadline, generated_at, engine_version, model_version, plan_hash, plan
                 FROM gameweek_plans WHERE team_id=$1`;
    if (gameweek != null) {
      params.push(gameweek);
      sql += ` AND gameweek=$2`;
    }
    sql += ` ORDER BY generated_at DESC LIMIT 1`;
    const result = await pool.query(sql, params);
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      team_id: Number(row.team_id),
      gameweek: Number(row.gameweek),
      deadline: row.deadline ? new Date(row.deadline).toISOString() : null,
      generated_at: new Date(row.generated_at).toISOString(),
      engine_version: row.engine_version,
      model_version: row.model_version,
      plan_hash: row.plan_hash,
      plan: row.plan,
    };
  }

  async claimDelivery(row: DeliveryClaimRow): Promise<ClaimResult> {
    const pool = this.requirePool();
    const leaseSeconds = Math.max(10, Math.floor(row.lease_seconds ?? DEFAULT_DELIVERY_LEASE_SECONDS));
    const claimToken = `claim-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    // One statement: insert a new claim, or take over a failed/pending/stale one.
    // A row already 'sent' matches no branch, so it can never be claimed again.
    const claimed = await pool.query(
      `INSERT INTO message_deliveries
         (team_id, gameweek, channel, idempotency_key, plan_id, status, state, claim_token,
          claimed_at, lease_expires_at, attempt_count, last_attempt_at)
       VALUES ($1,$2,$3,$4,$5,'sending','sending',$6, now(), now() + ($7 || ' seconds')::interval, 1, now())
       ON CONFLICT (idempotency_key) DO UPDATE
         SET state = 'sending',
             status = 'sending',
             claim_token = EXCLUDED.claim_token,
             claimed_at = now(),
             lease_expires_at = EXCLUDED.lease_expires_at,
             attempt_count = message_deliveries.attempt_count + 1,
             last_attempt_at = now()
         WHERE message_deliveries.state IN ('failed','pending')
            OR (message_deliveries.state = 'sending' AND message_deliveries.lease_expires_at <= now())
       RETURNING claim_token, state, lease_expires_at`,
      [row.team_id, row.gameweek, row.channel, row.idempotency_key, row.plan_id || null, claimToken, String(leaseSeconds)]
    );

    if (claimed.rowCount > 0) {
      return { claimed: true, state: "sending", claim_token: claimed.rows[0].claim_token, retry_after_seconds: 0 };
    }

    const current = await pool.query(
      `SELECT state, lease_expires_at FROM message_deliveries WHERE idempotency_key = $1`,
      [row.idempotency_key]
    );
    const state = (current.rows[0]?.state || "pending") as DeliveryState;
    const expiry = current.rows[0]?.lease_expires_at ? new Date(current.rows[0].lease_expires_at).getTime() : 0;
    const retryAfter = state === "sending" && expiry > Date.now() ? Math.max(1, Math.ceil((expiry - Date.now()) / 1000)) : 0;
    return { claimed: false, state, claim_token: null, retry_after_seconds: retryAfter };
  }

  async completeDelivery(args: {
    idempotency_key: string;
    claim_token?: string | null;
    state: "sent" | "failed";
    detail?: string | null;
  }): Promise<CompleteResult> {
    const pool = this.requirePool();
    // Only a row that is still 'sending' can move, and only its owner may move
    // it. A 'sent' row is therefore impossible to overwrite.
    const result = await pool.query(
      `UPDATE message_deliveries
         SET state = $2, status = $2, detail = COALESCE($3, detail), lease_expires_at = NULL, updated_at = now()
       WHERE idempotency_key = $1
         AND state = 'sending'
         AND ($4::text IS NULL OR claim_token = $4)
       RETURNING id, state`,
      [args.idempotency_key, args.state, args.detail ?? null, args.claim_token || null]
    );
    if (result.rowCount > 0) return { updated: true, state: args.state };
    const current = await pool.query(`SELECT state FROM message_deliveries WHERE idempotency_key = $1`, [args.idempotency_key]);
    return { updated: false, state: (current.rows[0]?.state || "pending") as DeliveryState };
  }

  async recordMessage(row: MessageDeliveryRow): Promise<{ duplicate: boolean; id: string }> {
    const pool = this.requirePool();
    // One statement decides it: insert, or reopen a row that never reached
    // "sent". A row already marked sent is left alone, so the conflict returns
    // no row and the caller knows it is a duplicate. This is atomic, so two
    // concurrent attempts cannot both come back as a first send.
    const result = await pool.query(
      `INSERT INTO message_deliveries
         (team_id, gameweek, channel, idempotency_key, plan_id, status, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (idempotency_key) DO UPDATE
         SET status = EXCLUDED.status,
             detail = EXCLUDED.detail,
             plan_id = COALESCE(EXCLUDED.plan_id, message_deliveries.plan_id),
             attempt_count = message_deliveries.attempt_count + 1,
             last_attempt_at = now()
         WHERE message_deliveries.status <> 'sent'
       RETURNING id, status`,
      [
        row.team_id,
        row.gameweek,
        row.channel,
        row.idempotency_key,
        row.plan_id || null,
        row.status || "sent",
        row.detail || null,
      ]
    );
    if (result.rowCount === 0) return { duplicate: true, id: "" };
    return { duplicate: false, id: String(result.rows[0]?.id ?? "") };
  }

  async recordDataSource(row: DataSourceRow): Promise<void> {
    const pool = this.requirePool();
    await pool.query(
      `INSERT INTO data_sources (source, fetched_at, gameweek, payload_hash, status, detail)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [row.source, row.fetched_at, row.gameweek ?? null, row.payload_hash ?? null, row.status || "ok", row.detail || null]
    );
  }

  async close(): Promise<void> {
    if (this.pool) await this.pool.end();
    this.pool = null;
  }
}

/**
 * The store the app should use. DATABASE_URL wins; without it the app keeps
 * history in files so nothing is lost on a free host with no database.
 */
export function createHistoryStore(env: NodeJS.ProcessEnv = process.env): HistoryStore {
  const url = (env.DATABASE_URL || "").trim();
  if (url) return new PostgresHistoryStore(url);
  return new FileHistoryStore();
}

let sharedStore: HistoryStore | null = null;

export function getHistoryStore(): HistoryStore {
  if (!sharedStore) sharedStore = createHistoryStore();
  return sharedStore;
}

/** Test hook: replace the process-wide store. */
export function setHistoryStore(store: HistoryStore | null): void {
  sharedStore = store;
}
