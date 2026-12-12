BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='3s';
CREATE SCHEMA IF NOT EXISTS seal_deferred;
REVOKE ALL ON SCHEMA seal_deferred FROM PUBLIC;
CREATE TABLE IF NOT EXISTS seal_deferred.intents (
 id text PRIMARY KEY CHECK(id ~ '^[a-f0-9]{64}$'),
 chain_id bigint NOT NULL, pool text NOT NULL, executor text NOT NULL,
 deadline bigint NOT NULL, envelope jsonb NOT NULL, reason text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS intents_executor_scan ON seal_deferred.intents
 (chain_id,lower(pool),lower(executor),id);
REVOKE ALL ON seal_deferred.intents FROM PUBLIC;
COMMIT;
