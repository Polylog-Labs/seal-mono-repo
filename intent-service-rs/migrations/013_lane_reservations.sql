BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='3s';
-- Notes reserved by executor lanes: independent instances, each with its own executor key and
-- journal, that share this database. A lane signs a transaction only after it holds every one
-- of its inputs here, so two lanes never broadcast spends of one note. `key` is
-- sha256("seal.lane-reservation|<chain>|<pool>|<nullifier>"), never the nullifier itself.
CREATE SCHEMA IF NOT EXISTS seal_lanes;
REVOKE ALL ON SCHEMA seal_lanes FROM PUBLIC;
CREATE TABLE IF NOT EXISTS seal_lanes.reservations (
 key text PRIMARY KEY CHECK(key ~ '^[a-f0-9]{64}$'),
 chain_id bigint NOT NULL, pool text NOT NULL, lane text NOT NULL,
 record text NOT NULL CHECK(length(record) <= 128),
 expires_at bigint NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS reservations_lane_record ON seal_lanes.reservations (lane, record);
REVOKE ALL ON seal_lanes.reservations FROM PUBLIC;
COMMIT;
