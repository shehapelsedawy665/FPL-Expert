-- Phase 1.3: atomic delivery claim.
--
-- Phase 1.2 could stop a duplicate ROW but not a duplicate SEND: two senders
-- could both read "no record yet" and both send before either wrote. This adds
-- a claim the sender must take before it sends anything.
--
-- States: pending -> sending -> sent | failed. A failed or stale 'sending' claim
-- can be taken again; a 'sent' row can never be claimed or overwritten.
--
-- Existing rows keep their history: `status` is left as it was, and `state` is
-- backfilled from it.

BEGIN;

ALTER TABLE message_deliveries ADD COLUMN IF NOT EXISTS state TEXT;
ALTER TABLE message_deliveries ADD COLUMN IF NOT EXISTS claim_token TEXT;
ALTER TABLE message_deliveries ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE message_deliveries ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;
ALTER TABLE message_deliveries ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

UPDATE message_deliveries
SET state = CASE
              WHEN status = 'sent' THEN 'sent'
              WHEN status = 'failed' THEN 'failed'
              ELSE 'pending'
            END
WHERE state IS NULL;

ALTER TABLE message_deliveries ALTER COLUMN state SET DEFAULT 'pending';
ALTER TABLE message_deliveries ALTER COLUMN state SET NOT NULL;

ALTER TABLE message_deliveries DROP CONSTRAINT IF EXISTS message_deliveries_state_check;
ALTER TABLE message_deliveries
  ADD CONSTRAINT message_deliveries_state_check
  CHECK (state IN ('pending', 'sending', 'sent', 'failed'));

CREATE INDEX IF NOT EXISTS message_deliveries_state_idx
  ON message_deliveries (state, lease_expires_at);

-- One row per delivery key stays the rule: the key is still unique, so a
-- second claim has to go through the conflict branch, which is where the
-- ownership decision is made atomically.
COMMIT;
