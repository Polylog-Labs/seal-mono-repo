BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='3s';
-- What margin rescues (runtime/rescue.rs) cost this relayer beyond its fees, by UTC day: one row per
-- rescued account and one, `*`, for all of them. Every executor lane sharing this database draws
-- on these budgets, and a restart keeps them. `spent` is wei.
CREATE SCHEMA IF NOT EXISTS seal_rescue;
REVOKE ALL ON SCHEMA seal_rescue FROM PUBLIC;
CREATE TABLE IF NOT EXISTS seal_rescue.spend (
 chain_id bigint NOT NULL, pool text NOT NULL CHECK(pool ~ '^0x[a-f0-9]{40}$'),
 day bigint NOT NULL CHECK(day >= 0),
 account text NOT NULL CHECK(account ~ '^0x[a-f0-9]{40}$' OR account = '*'),
 spent numeric(78,0) NOT NULL CHECK(spent >= 0),
 PRIMARY KEY(chain_id, pool, day, account));
REVOKE ALL ON seal_rescue.spend FROM PUBLIC;
COMMIT;
