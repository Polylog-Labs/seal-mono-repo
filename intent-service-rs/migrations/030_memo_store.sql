-- Applied explicitly by `make delivery-migrate`. Never by a request.
-- The memo store of the hash-based pool: each memo keyed by keccak256 of its bytes (the memoHash its
-- action binds on chain). The unused envelope tables are dropped: nothing on the hash-based
-- pool reads them. Account backups, roles and passwords are untouched.
BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='3s';
CREATE SCHEMA IF NOT EXISTS seal_delivery;
REVOKE ALL ON SCHEMA seal_delivery FROM PUBLIC;
DROP TABLE IF EXISTS seal_delivery.headers;
DROP TABLE IF EXISTS seal_delivery.blobs;
DROP FUNCTION IF EXISTS seal_delivery.expire();
DROP FUNCTION IF EXISTS seal_delivery.immutable() CASCADE;
CREATE TABLE IF NOT EXISTS seal_delivery.state (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  version integer NOT NULL,
  total_bytes bigint NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
  max_bytes bigint NOT NULL DEFAULT 1073741824 CHECK (max_bytes > 0)
);
ALTER TABLE seal_delivery.state DROP CONSTRAINT IF EXISTS state_version_check;
INSERT INTO seal_delivery.state(id, version) VALUES (true, 2)
  ON CONFLICT (id) DO UPDATE SET version = 2;
-- A memo is provisional (expires_at set) until an indexed Transact or Consolidate binds its hash;
-- then it is backed (expires_at null) and joins the feed (sequence set, in the order it was backed).
-- relayed: the relayer stored it for an action it submitted, so it is outside the upload quota.
CREATE TABLE IF NOT EXISTS seal_delivery.memos (
  memo_hash bytea PRIMARY KEY CHECK (length(memo_hash) = 32),
  memo bytea NOT NULL CHECK (length(memo) = 1502 AND get_byte(memo, 0) = 2),
  stored_at bigint NOT NULL,
  expires_at bigint,
  block bigint,
  sequence bigint UNIQUE,
  relayed boolean NOT NULL DEFAULT false,
  CHECK ((expires_at IS NULL) = (sequence IS NOT NULL))
);
ALTER TABLE seal_delivery.memos ADD COLUMN IF NOT EXISTS relayed boolean NOT NULL DEFAULT false;
-- Reconcile upgrades without resetting the configured limit or forgetting stored data.
-- Include the same per-row allowance as STORED_BYTES in storage/delivery.rs.
UPDATE seal_delivery.state SET total_bytes=(SELECT count(*) FROM seal_delivery.memos)*(1502+256) WHERE id;
CREATE SEQUENCE IF NOT EXISTS seal_delivery.memo_sequence;
CREATE INDEX IF NOT EXISTS memos_expiry ON seal_delivery.memos(expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS memos_uploads ON seal_delivery.memos(stored_at) WHERE expires_at IS NOT NULL AND NOT relayed;
REVOKE ALL ON ALL TABLES IN SCHEMA seal_delivery FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA seal_delivery FROM PUBLIC;
COMMIT;
