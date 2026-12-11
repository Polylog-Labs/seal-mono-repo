-- Initialize the private account backup store. Safe to rerun.
-- Account backups, format 2. Each copy has its own slot, named by SHA-256 of a one-time
-- (Lamport) public key that only its owner's recovery words derive; every write, the first
-- included, is signed by that key, so only the owner fills a slot, and a slot is written once.
-- An erased copy keeps only its erase token. Nothing here identifies an account, links two
-- copies, or records when or in what order anything was written; nothing can decrypt a copy.
--
BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='3s';
SELECT pg_advisory_xact_lock(73495261010);
CREATE SCHEMA IF NOT EXISTS seal_backup;
REVOKE ALL ON SCHEMA seal_backup FROM PUBLIC;
CREATE TABLE IF NOT EXISTS seal_backup.state (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  version integer NOT NULL CHECK (version = 2),
  total_bytes bigint NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
  max_bytes bigint NOT NULL DEFAULT 8589934592 CHECK (max_bytes > 0)
);
CREATE TABLE IF NOT EXISTS seal_backup.stamps (
  hash bytea PRIMARY KEY CHECK (octet_length(hash) = 32),
  expires_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS stamps_expiry ON seal_backup.stamps(expires_at);
CREATE TABLE IF NOT EXISTS seal_backup.copies (
  id bytea PRIMARY KEY CHECK (octet_length(id) = 32),
  data bytea CHECK (octet_length(data) = 1048576),
  signature bytea CHECK (octet_length(signature) = 16384),
  erase bytea CHECK (octet_length(erase) = 32),
  token bytea CHECK (octet_length(token) = 32),
  -- Stored (data, signature, erase commitment) or erased (the token alone).
  CHECK ((data IS NOT NULL AND signature IS NOT NULL AND erase IS NOT NULL AND token IS NULL)
      OR (data IS NULL AND signature IS NULL AND erase IS NULL AND token IS NOT NULL))
);

-- Earlier relayers created format-2 copies without updating the singleton's version check.
-- Preserve the copies and the configured quota. Count only bytes used by the current format.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM seal_backup.state WHERE id AND version = 1) THEN
    ALTER TABLE seal_backup.state DROP CONSTRAINT state_version_check;
    UPDATE seal_backup.state SET version = 2, total_bytes = (
      SELECT COALESCE(SUM(octet_length(data) + octet_length(signature)), 0)
      FROM seal_backup.copies
    ) WHERE id;
    ALTER TABLE seal_backup.state ADD CONSTRAINT state_version_check CHECK (version = 2);
  END IF;
END $$;
INSERT INTO seal_backup.state(id, version) VALUES (true, 2) ON CONFLICT DO NOTHING;
REVOKE ALL ON ALL TABLES IN SCHEMA seal_backup FROM PUBLIC;
COMMIT;
