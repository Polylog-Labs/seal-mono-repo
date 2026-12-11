-- Applied by `make run` at every start (and by `make delivery-migrate`). Never by a request.
-- Additive and self-contained: transfer delivery, the intent book, backups, roles and passwords
-- are untouched.
--
-- Deposits this relayer handles on the hash-based pool.
--
-- `watched`: deposit addresses (`SealDepositAddressFactory`) it watches and sweeps for their
-- capped fee. A row is one address the app registered: its terms, which every sweep publishes in
-- its calldata anyway, and what the watcher last saw of it. Nothing here says who registered it:
-- the per-client limit counts each client's registrations per UTC day in `clients`, apart from
-- the addresses, and the counts are dropped after a day. A client is the keyed hash the API
-- already limits requests by, never an IP address.
--
-- `sponsored`: deposits owners signed for `DepositAdapter` that this relayer submits, one row per
-- owner and adapter nonce, so two requests with one nonce never both go out.
BEGIN;
SET LOCAL statement_timeout='5s';
SET LOCAL lock_timeout='3s';
SELECT pg_advisory_xact_lock(73495261018);
CREATE SCHEMA IF NOT EXISTS seal_deposit_addresses;
REVOKE ALL ON SCHEMA seal_deposit_addresses FROM PUBLIC;
CREATE TABLE IF NOT EXISTS seal_deposit_addresses.watched(
  chain_id bigint NOT NULL CHECK(chain_id>0),
  factory bytea NOT NULL CHECK(octet_length(factory)=20),
  address bytea NOT NULL CHECK(octet_length(address)=20),
  terms jsonb NOT NULL CHECK(jsonb_typeof(terms)='object' AND octet_length(terms::text)<=1024),
  state text NOT NULL CHECK(state IN ('watching','received','sweeping','swept','failed')),
  -- Watched until then: a day after the last registration while unfunded, `expireDays` once
  -- funded. Kept a week longer for its status.
  expires_at bigint NOT NULL CHECK(expires_at>0),
  next_check_at bigint NOT NULL CHECK(next_check_at>=0),
  -- What was last seen to sweep, and the fee a sweep of it pays (token units, decimal).
  amount text CHECK(amount IS NULL OR amount ~ '^(0|[1-9][0-9]{0,77})$'),
  fee text CHECK(fee IS NULL OR fee ~ '^(0|[1-9][0-9]{0,77})$'),
  -- This relayer's last sweep, and when it was sent.
  transaction_hash bytea CHECK(transaction_hash IS NULL OR octet_length(transaction_hash)=32),
  sent_at bigint,
  -- For a swept address: whether this relayer swept it.
  by_relayer boolean,
  sweeps integer NOT NULL DEFAULT 0 CHECK(sweeps>=0),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  reason text CHECK(reason IS NULL OR reason ~ '^[A-Za-z_]{1,64}$'),
  PRIMARY KEY(chain_id,factory,address)
);
-- When the address was first registered (to the hour): a full list evicts the oldest unfunded.
ALTER TABLE seal_deposit_addresses.watched ADD COLUMN IF NOT EXISTS registered_at bigint NOT NULL DEFAULT 0;
-- When funds were first seen: an unfunded address lives a day, a funded one `expireDays`.
ALTER TABLE seal_deposit_addresses.watched ADD COLUMN IF NOT EXISTS funded_at bigint;
-- The first block screening looks for the address's funders in.
ALTER TABLE seal_deposit_addresses.watched ADD COLUMN IF NOT EXISTS from_block bigint NOT NULL DEFAULT 0;
-- Remove registrations containing a recovery hash, which this factory cannot derive.
DELETE FROM seal_deposit_addresses.watched WHERE terms ? 'recoveryHash';
CREATE INDEX IF NOT EXISTS watched_due ON seal_deposit_addresses.watched(chain_id,factory,next_check_at);
CREATE TABLE IF NOT EXISTS seal_deposit_addresses.clients(
  client bytea NOT NULL CHECK(octet_length(client)=32),
  day bigint NOT NULL CHECK(day>=0),
  registrations integer NOT NULL CHECK(registrations>0),
  PRIMARY KEY(client,day)
);
CREATE TABLE IF NOT EXISTS seal_deposit_addresses.sponsored(
  chain_id bigint NOT NULL CHECK(chain_id>0),
  adapter bytea NOT NULL CHECK(octet_length(adapter)=20),
  owner bytea NOT NULL CHECK(octet_length(owner)=20),
  nonce text NOT NULL CHECK(nonce ~ '^(0|[1-9][0-9]{0,77})$'),
  -- The request's EIP-712 digest: its status ID, and what an exact retry matches.
  id bytea NOT NULL CHECK(octet_length(id)=32),
  submission jsonb NOT NULL CHECK(jsonb_typeof(submission)='object' AND octet_length(submission::text)<=4096),
  fee text NOT NULL CHECK(fee ~ '^(0|[1-9][0-9]{0,77})$'),
  state text NOT NULL CHECK(state IN ('queued','sent','confirmed','failed','expired')),
  deadline bigint NOT NULL,
  next_check_at bigint NOT NULL,
  transaction_hash bytea CHECK(transaction_hash IS NULL OR octet_length(transaction_hash)=32),
  sent_at bigint,
  reason text CHECK(reason IS NULL OR reason ~ '^[A-Za-z_]{1,64}$'),
  created_at bigint NOT NULL,
  PRIMARY KEY(chain_id,adapter,owner,nonce)
);
CREATE UNIQUE INDEX IF NOT EXISTS sponsored_id ON seal_deposit_addresses.sponsored(id);
CREATE INDEX IF NOT EXISTS sponsored_due ON seal_deposit_addresses.sponsored(chain_id,adapter,next_check_at) WHERE state IN ('queued','sent');
REVOKE ALL ON ALL TABLES IN SCHEMA seal_deposit_addresses FROM PUBLIC;
COMMIT;
