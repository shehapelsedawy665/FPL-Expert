-- Phase 1: historical record for the FPL Expert engine.
--
-- Design rules:
--   * Append only. A prediction is written once, before the deadline, and is
--     never updated. A new model version writes new rows.
--   * Actuals are written after a gameweek finishes, keyed by (gameweek, player)
--     so a re-run of the results import cannot duplicate them.
--   * Every table carries the timestamps needed to prove what was known when.
--
-- Safe to run more than once: every statement is IF NOT EXISTS.

BEGIN;

-- ---------------------------------------------------------------------------
-- G. Model versions and configurations
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS model_versions (
  id             BIGSERIAL PRIMARY KEY,
  engine_name    TEXT        NOT NULL,
  engine_version TEXT        NOT NULL,
  config         JSONB       NOT NULL DEFAULT '{}'::jsonb,
  weights_file   TEXT,
  fitted_at      TIMESTAMPTZ,
  notes          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (engine_name, engine_version)
);

-- ---------------------------------------------------------------------------
-- H. Data source timestamps
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS data_sources (
  id           BIGSERIAL PRIMARY KEY,
  source       TEXT        NOT NULL,            -- e.g. fpl_bootstrap, fpl_fixtures, entry_history
  fetched_at   TIMESTAMPTZ NOT NULL,
  gameweek     INTEGER,
  payload_hash TEXT,
  status       TEXT        NOT NULL DEFAULT 'ok', -- ok | error | cached
  detail       TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS data_sources_source_time_idx
  ON data_sources (source, fetched_at DESC);

-- ---------------------------------------------------------------------------
-- A. Gameweek prediction snapshots
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gameweek_plans (
  id              BIGSERIAL PRIMARY KEY,
  team_id         BIGINT      NOT NULL,
  gameweek        INTEGER     NOT NULL,
  deadline        TIMESTAMPTZ,
  generated_at    TIMESTAMPTZ NOT NULL,
  engine_name     TEXT        NOT NULL DEFAULT 'app_engine',
  engine_version  TEXT        NOT NULL,
  model_version   TEXT        NOT NULL,
  plan_hash       TEXT        NOT NULL,
  plan            JSONB       NOT NULL,
  is_last_known_good BOOLEAN  NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (team_id, gameweek, plan_hash)
);

CREATE INDEX IF NOT EXISTS gameweek_plans_lookup_idx
  ON gameweek_plans (team_id, gameweek, generated_at DESC);

-- ---------------------------------------------------------------------------
-- B. Player level predictions (one row per player per plan)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS player_predictions (
  id                   BIGSERIAL PRIMARY KEY,
  plan_id              BIGINT      NOT NULL REFERENCES gameweek_plans(id) ON DELETE CASCADE,
  team_id              BIGINT      NOT NULL,
  gameweek             INTEGER     NOT NULL,
  player_id            BIGINT      NOT NULL,
  web_name             TEXT,
  position             TEXT,
  club_id              INTEGER,
  expected_points      NUMERIC(6,3) NOT NULL,
  expected_minutes     NUMERIC(6,2),
  probability_start    NUMERIC(5,4),
  probability_appearance NUMERIC(5,4),
  confidence           NUMERIC(5,4),
  role                 TEXT        NOT NULL,   -- starter | bench_gk | bench
  bench_order          INTEGER,
  is_captain           BOOLEAN     NOT NULL DEFAULT false,
  is_vice              BOOLEAN     NOT NULL DEFAULT false,
  warnings             JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS player_predictions_plan_idx
  ON player_predictions (plan_id);
CREATE INDEX IF NOT EXISTS player_predictions_gw_player_idx
  ON player_predictions (gameweek, player_id);

-- Predictions are history: refuse edits after the fact.
CREATE OR REPLACE FUNCTION reject_prediction_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'player_predictions is append-only; write a new plan version instead';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS player_predictions_no_update ON player_predictions;
CREATE TRIGGER player_predictions_no_update
  BEFORE UPDATE ON player_predictions
  FOR EACH ROW EXECUTE FUNCTION reject_prediction_update();

-- ---------------------------------------------------------------------------
-- D. Captaincy predictions and actual returns
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS captaincy_predictions (
  id                 BIGSERIAL PRIMARY KEY,
  plan_id            BIGINT      NOT NULL REFERENCES gameweek_plans(id) ON DELETE CASCADE,
  team_id            BIGINT      NOT NULL,
  gameweek           INTEGER     NOT NULL,
  captain_id         BIGINT      NOT NULL,
  captain_name       TEXT,
  vice_id            BIGINT,
  vice_name          TEXT,
  captain_expected_points NUMERIC(6,3),
  vice_expected_points    NUMERIC(6,3),
  joint_expectation  NUMERIC(6,3),
  runner_up_captain_id BIGINT,
  margin             NUMERIC(6,3),
  reason             TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS captaincy_actuals (
  id             BIGSERIAL PRIMARY KEY,
  team_id        BIGINT      NOT NULL,
  gameweek       INTEGER     NOT NULL,
  captain_id     BIGINT      NOT NULL,
  captain_points INTEGER,
  doubled_points INTEGER,
  vice_id        BIGINT,
  recorded_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (team_id, gameweek)
);

-- ---------------------------------------------------------------------------
-- E. Transfer recommendations
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS transfer_recommendations (
  id               BIGSERIAL PRIMARY KEY,
  plan_id          BIGINT      NOT NULL REFERENCES gameweek_plans(id) ON DELETE CASCADE,
  team_id          BIGINT      NOT NULL,
  gameweek         INTEGER     NOT NULL,
  decision         TEXT        NOT NULL,       -- HOLD | TRANSFER
  out_player_id    BIGINT,
  out_player_name  TEXT,
  in_player_id     BIGINT,
  in_player_name   TEXT,
  expected_gain    NUMERIC(7,3),
  horizon          INTEGER,
  hit_cost         NUMERIC(7,3) NOT NULL DEFAULT 0,
  noise_threshold  NUMERIC(7,3),
  reason           TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- F. Chip decisions
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chip_decisions (
  id                BIGSERIAL PRIMARY KEY,
  plan_id           BIGINT      NOT NULL REFERENCES gameweek_plans(id) ON DELETE CASCADE,
  team_id           BIGINT      NOT NULL,
  gameweek          INTEGER     NOT NULL,
  chip              TEXT        NOT NULL,
  decision          TEXT        NOT NULL,      -- PLAY_NOW | CONSIDER | SAVE | USED | NO_DATA
  available         BOOLEAN     NOT NULL,
  expires_after_gameweek INTEGER,
  estimated_gain    NUMERIC(7,3),
  reason            TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- C. Actual player results (written after the gameweek finishes)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS actual_player_results (
  id             BIGSERIAL PRIMARY KEY,
  gameweek       INTEGER     NOT NULL,
  player_id      BIGINT      NOT NULL,
  minutes        INTEGER,
  total_points   INTEGER,
  goals          INTEGER,
  assists        INTEGER,
  bonus          INTEGER,
  source         TEXT        NOT NULL DEFAULT 'fpl_event_live',
  recorded_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (gameweek, player_id)
);

-- ---------------------------------------------------------------------------
-- Message delivery log: stops the same plan being messaged twice
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS message_deliveries (
  id              BIGSERIAL PRIMARY KEY,
  team_id         BIGINT      NOT NULL,
  gameweek        INTEGER     NOT NULL,
  channel         TEXT        NOT NULL,
  idempotency_key TEXT        NOT NULL,
  plan_id         BIGINT      REFERENCES gameweek_plans(id) ON DELETE SET NULL,
  status          TEXT        NOT NULL DEFAULT 'sent',  -- sent | failed | skipped
  detail          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (idempotency_key)
);

-- ---------------------------------------------------------------------------
-- Convenience view: prediction against outcome, for the error metric
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW prediction_vs_actual AS
SELECT
  p.team_id,
  p.gameweek,
  p.player_id,
  p.web_name,
  p.expected_points,
  a.total_points AS actual_points,
  (p.expected_points - a.total_points) AS error
FROM player_predictions p
JOIN actual_player_results a
  ON a.gameweek = p.gameweek AND a.player_id = p.player_id;

COMMIT;
