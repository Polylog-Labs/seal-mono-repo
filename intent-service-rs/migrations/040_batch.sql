BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='3s';
CREATE SCHEMA IF NOT EXISTS seal_batch;
REVOKE ALL ON SCHEMA seal_batch FROM PUBLIC;
-- One row per admitted batch slot: its status and record (`batch::Slot`), proof and memo.
CREATE TABLE IF NOT EXISTS seal_batch.slots (
 id text PRIMARY KEY CHECK(id ~ '^[a-f0-9]{64}$'),
 chain_id bigint NOT NULL, pool text NOT NULL, executor text NOT NULL,
 status text NOT NULL, record jsonb NOT NULL, proof bytea NOT NULL, memo bytea NOT NULL,
 updated_at bigint NOT NULL);
CREATE INDEX IF NOT EXISTS slots_by_status ON seal_batch.slots
 (chain_id,lower(pool),lower(executor),status);
-- The nullifiers of live slots: no two slots spend one note.
CREATE TABLE IF NOT EXISTS seal_batch.locks (
 key text PRIMARY KEY, slot text NOT NULL REFERENCES seal_batch.slots(id) ON DELETE CASCADE);
-- Batches being aggregated or settled (`batch::Batch`), and finished ones.
CREATE TABLE IF NOT EXISTS seal_batch.batches (
 id text PRIMARY KEY, chain_id bigint NOT NULL, pool text NOT NULL, executor text NOT NULL,
 open boolean NOT NULL, record jsonb NOT NULL, updated_at bigint NOT NULL);
-- One executor settles one batch at a time: a second open batch is refused.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_batch ON seal_batch.batches
 (chain_id,lower(pool),lower(executor)) WHERE open;
-- Hourly median base fees (`batch::gas`), by chain and the network fees are quoted at.
CREATE TABLE IF NOT EXISTS seal_batch.gas (
 chain_id bigint NOT NULL, source text NOT NULL, bucket bigint NOT NULL,
 median_wei text NOT NULL CHECK(median_wei ~ '^[0-9]{1,78}$'),
 PRIMARY KEY(chain_id, source, bucket));
REVOKE ALL ON ALL TABLES IN SCHEMA seal_batch FROM PUBLIC;
COMMIT;
