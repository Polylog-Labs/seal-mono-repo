-- Opened only when the Sepolia dispenser is enabled. No wallet or sender data.
BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='3s';
SELECT pg_advisory_xact_lock(73495261041);
CREATE SCHEMA IF NOT EXISTS seal_dispenser;
REVOKE ALL ON SCHEMA seal_dispenser FROM PUBLIC;

-- All instances serving a pool from the same database must read the same ciphertext.
CREATE TABLE IF NOT EXISTS seal_dispenser.inventories (
  pool bytea PRIMARY KEY CHECK (octet_length(pool) = 20),
  key_id bytea NOT NULL CHECK (octet_length(key_id) = 32)
);
CREATE TABLE IF NOT EXISTS seal_dispenser.payments (
  pool bytea NOT NULL REFERENCES seal_dispenser.inventories(pool),
  commitment bytea NOT NULL CHECK (octet_length(commitment) = 32),
  nullifier bytea NOT NULL CHECK (octet_length(nullifier) = 32),
  expires bigint NOT NULL CHECK (expires > 0),
  refund_after bigint NOT NULL CHECK (refund_after >= expires),
  sealed bytea,
  receipt bytea CHECK (octet_length(receipt) = 32),
  PRIMARY KEY (pool, commitment),
  UNIQUE (pool, receipt)
);
-- A link its donor kept for the iPhone app. The public page never counts or issues one.
ALTER TABLE seal_dispenser.payments ADD COLUMN IF NOT EXISTS app_only boolean NOT NULL DEFAULT false;
-- Older donations are tagged when the dispenser opens the inventory.
ALTER TABLE seal_dispenser.payments ADD COLUMN IF NOT EXISTS asset_tag bytea
  CHECK (octet_length(asset_tag) = 32);
-- Only links accepted ahead of the finalized index need a canonical block check at handout.
ALTER TABLE seal_dispenser.payments ADD COLUMN IF NOT EXISTS funding_block bigint CHECK (funding_block >= 0);
ALTER TABLE seal_dispenser.payments ADD COLUMN IF NOT EXISTS funding_hash bytea CHECK (octet_length(funding_hash) = 32);
CREATE INDEX IF NOT EXISTS dispenser_available ON seal_dispenser.payments(pool, expires, commitment)
  WHERE receipt IS NULL AND sealed IS NOT NULL;
CREATE INDEX IF NOT EXISTS dispenser_cleanup ON seal_dispenser.payments(refund_after);
COMMIT;
