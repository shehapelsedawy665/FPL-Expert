-- Phase 1.2: snapshot integrity and delivery retry support.
--
-- Fixes found by the Phase 1.1 verification:
--   * gameweek_plans could be updated or deleted, and ON DELETE CASCADE would
--     have taken every prediction with it;
--   * message_deliveries could not tell a retry from a duplicate;
--   * is_last_known_good was never written or read, so it implied an approval
--     that does not exist.
--
-- No historical row is deleted or rewritten here. The one column dropped was
-- never written by any code path.

BEGIN;

-- 1. Plans are history: refuse UPDATE and DELETE outright.
CREATE OR REPLACE FUNCTION reject_plan_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'gameweek_plans is append-only: write a new snapshot instead';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS gameweek_plans_no_update ON gameweek_plans;
CREATE TRIGGER gameweek_plans_no_update
  BEFORE UPDATE ON gameweek_plans
  FOR EACH ROW EXECUTE FUNCTION reject_plan_mutation();

DROP TRIGGER IF EXISTS gameweek_plans_no_delete ON gameweek_plans;
CREATE TRIGGER gameweek_plans_no_delete
  BEFORE DELETE ON gameweek_plans
  FOR EACH ROW EXECUTE FUNCTION reject_plan_mutation();

-- 2. A plan cannot take its predictions down with it. Re-point the foreign key
--    from ON DELETE CASCADE to ON DELETE RESTRICT (same constraint, new rule).
ALTER TABLE player_predictions        DROP CONSTRAINT IF EXISTS player_predictions_plan_id_fkey;
ALTER TABLE captaincy_predictions     DROP CONSTRAINT IF EXISTS captaincy_predictions_plan_id_fkey;
ALTER TABLE transfer_recommendations  DROP CONSTRAINT IF EXISTS transfer_recommendations_plan_id_fkey;
ALTER TABLE chip_decisions            DROP CONSTRAINT IF EXISTS chip_decisions_plan_id_fkey;

ALTER TABLE player_predictions
  ADD CONSTRAINT player_predictions_plan_id_fkey
  FOREIGN KEY (plan_id) REFERENCES gameweek_plans(id) ON DELETE RESTRICT;
ALTER TABLE captaincy_predictions
  ADD CONSTRAINT captaincy_predictions_plan_id_fkey
  FOREIGN KEY (plan_id) REFERENCES gameweek_plans(id) ON DELETE RESTRICT;
ALTER TABLE transfer_recommendations
  ADD CONSTRAINT transfer_recommendations_plan_id_fkey
  FOREIGN KEY (plan_id) REFERENCES gameweek_plans(id) ON DELETE RESTRICT;
ALTER TABLE chip_decisions
  ADD CONSTRAINT chip_decisions_plan_id_fkey
  FOREIGN KEY (plan_id) REFERENCES gameweek_plans(id) ON DELETE RESTRICT;

-- 3. The misleading column. Nothing writes it, so nothing depends on it.
ALTER TABLE gameweek_plans DROP COLUMN IF EXISTS is_last_known_good;

-- 4. What "the snapshot to send" means, expressed as a query rather than a flag:
--    the newest snapshot for that team and gameweek. No approval is implied.
CREATE OR REPLACE VIEW latest_gameweek_plans AS
SELECT DISTINCT ON (team_id, gameweek)
  id, team_id, gameweek, deadline, generated_at, engine_version, model_version, plan_hash, plan, created_at
FROM gameweek_plans
ORDER BY team_id, gameweek, generated_at DESC, id DESC;

-- 5. Delivery retries: a failed attempt can be retried, a sent one cannot.
ALTER TABLE message_deliveries ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE message_deliveries ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS message_deliveries_lookup_idx
  ON message_deliveries (team_id, gameweek, channel, status);

COMMIT;
