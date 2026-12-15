# Incident Runbooks

What the team does when something SEAL depends on fails or is taken over. This page is public,
so it describes responses, not weaknesses.

User funds are held by the pool contracts, and users can withdraw with their recovery words, an RPC,
the proof files and the deployment, without the team or a relayer. Payments from others, open orders
and some private-quote notes have
[their own steps](../guides/CROPS.md#leave-without-the-app). Most incidents are
therefore about two things: users being shown a copy of the app that is not ours, and actions
being delayed. The first duty in any incident is to stop users trusting a bad copy and to tell
them how to reach a good one.

## Roles

| Role                 | Who                                                            | Does                                                               |
| -------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------ |
| Incident lead        | The first team member who confirms the incident                | Owns the decision log and the timeline, assigns the other roles    |
| Operator             | Whoever holds access to the affected system                    | Registrar and DNS, Vercel, the GitHub organization, a relayer host |
| Pool manager signers | The owners of the pool manager Safe ([multisig](MULTISIGS.md)) | Owner changes and every pool manager transaction                   |
| Communications       | One named person per incident                                  | Posts every user message, and only verified ones                   |

Keep the contact sheet (phone numbers, registrar and hosting support lines, every Safe owner)
offline and outside this repository. Two people agree on every message before it is posted, and
on every new address (URL, CID, onion address) users are sent to.

### Reporting contact

Keep the primary and backup responders and the renewal owner on the private
roster. Check both sites and the reviewed [disclosure policy](https://sealpool.app/security-policy.txt)
after publishing. For advance notice, run this check with a renewal window that
leaves the team enough time to update both records. This example uses 30 days.

```sh
node --experimental-strip-types scripts/ops/check-security-contacts.ts --published \
  --contact mailto:security@sealpool.app --policy https://sealpool.app/security-policy.txt \
  --renew-within-days 30
```

The check makes public HTTP requests only. With approval, send a benign test
report, confirm receipt by both responders and exercise escalation. Record
the date, outcome and follow-up in the launch decision. Keep messages and
private addresses off the public tracker.

## What users are told, everywhere

- **Never** ask users to sign, approve, connect, upload a file or type their recovery words in
  an incident message. A message that asks for any of these is not from SEAL.
- Post on channels that do not depend on the affected system: if the domain is affected, not on
  the docs site; if GitHub is affected, not only in the repository.
- Give users a way to reach the app that does not depend on the affected system: the IPFS CID,
  the onion address and the ENS name in
  [`releases/site/release.json`](../../releases/site/release.json), a [mirror](MIRRORS.md) they run
  themselves (`make mirror`), or the `seal` command line wallet.
- Close every incident with a short public summary: what happened, the window, who was affected
  and what changed.

## Detection

### External probe

[`scripts/ops/probe.ts`](../../scripts/ops/probe.ts) checks, from outside the hosts it watches:

- each site answers 200 with HTML and the hosted security headers, and, with `--manifest`, serves
  the exact bytes of every file listed in the [release manifest](../../scripts/release/README.md);
- the relayer's `/relay/health`: live, on the expected chain, signing, a chain head younger than
  `--max-head-age` and an executor holding at least `--min-executor-eth`;
- On chain 1, the pool and full relayer commit must match the locally verified release.
  The commit is a label. Verify the [installed executables](../../scripts/release/README.md#linux-executables)
  against the signed manifest at their final paths, including after a restart or rollback.
- the relayer's `/relay/metrics`: the head age, signed transactions stuck unmined, and the
  executor's runway at its daily budget.
- For each optional `--backup https://archive.example`, the probe reads only
  `/archive/backup/info`. It checks the format, bucket size and separate read
  and write signals. It never requests an account slot or follows advertised peers.
  Omit the flag for services without backups. Repeat it for each approved archive.
  An archive may be readable even when it needs [more capacity](SIMPLE_RELAYER.md#set-a-backup-budget).
  Monitor physical free space on the database and WAL volumes separately.

It exits 1 when a check fails and 2 on a usage error, so any cron job or uptime monitor that
alerts on a non-zero exit can run it:

```sh
# Every five minutes, from a machine that hosts none of these services.
*/5 * * * * cd /opt/seal && node --experimental-strip-types scripts/ops/probe.ts --chain-id 1 --manifest releases/site/release-manifest.json || notify-team
```

The GitHub `External probe` workflow runs on demand from the Actions tab. Repository variables
set its targets and limits. A chain-1 probe requires the release manifest in the checkout. The staging probe checks it when available.

Before mainnet activation, the on-call operator configures a recurring probe on a host independent
of GitHub, the wallet and the relayer. Use the five-minute cadence above and record the active
operator, cadence and last rehearsal in the candidate evidence. Supply the approved chain ID,
wallet and relayer endpoints, and a local copy of the verified signed release manifest.

From the probe host, rehearse with an unhealthy test relayer and, separately, a test wallet
serving HTML that differs from the approved manifest. Also check that an old relayer
revision triggers a separate alert on chain 1. For each case, verify that the designated
destination receives an alert, then restore the healthy target and verify that the alert clears.
Record the outcomes and timestamps in the candidate evidence. Keep destinations and credentials
in the private operations roster.

### Relayer metrics

Scrape `GET /relay/metrics` ([metrics reference](SIMPLE_RELAYER.md#rpc-budget-and-metrics)) and
alert with these rules. The first four are the relayer's own; the rest cover the scrape itself,
spending and refused submissions.

```yaml
groups:
  - name: seal-relayer
    rules:
      - alert: SealHeadStale
        expr: seal_chain_head_age_seconds > 120
        for: 2m
      - alert: SealNonceStuck
        expr: seal_executor_nonce_lag > 0 and seal_executor_nonce_lag_blocks > 2
        for: 1m
      - alert: SealExecutorRunway
        expr: seal_executor_runway_days{basis="budget"} < 1
        for: 10m
      - alert: SealRpcFailing
        expr: sum(rate(seal_rpc_errors_total{kind!="revert"}[5m])) > 0.2
        for: 10m
      - alert: SealMetricsDown
        # The scrape itself fails: the service, its host or its proxy is down.
        expr: up{job="seal-relayer"} == 0
        for: 5m
      - alert: SealSpendingFast
        # At last week's spending, the executor runs dry within three days.
        expr: seal_executor_runway_days{basis="spend"} < 3
        for: 30m
      - alert: SealSubmissionsRefused
        # Submissions refused because the relayer cannot read the chain or the deployment.
        expr: sum(rate(seal_admission_total{stage=~"rpc_unavailable|deployment_unavailable"}[10m])) > 0
        for: 10m
```

### Alerts and their runbooks

| Alert                                                             | Comes from                         | Runbook                                                                                      |
| ----------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------- |
| A site is unreachable, lost its headers or serves another release | Probe                              | [Domain or DNS](#domain-or-dns-hijack), [Vercel](#vercel-compromise)                         |
| A certificate SEAL did not request; a DNS or registrar change     | CT monitor, registrar, DNS alerts  | [Domain or DNS](#domain-or-dns-hijack)                                                       |
| A deployment, member or environment change nobody made            | Vercel notifications and audit log | [Vercel](#vercel-compromise)                                                                 |
| A push, key, secret, webhook or protection change nobody made     | GitHub audit log and notifications | [GitHub](#github-compromise)                                                                 |
| `SealHeadStale`, `SealRpcFailing`, `SealSubmissionsRefused`       | Metrics, probe                     | [RPC outage](#rpc-outage)                                                                    |
| `SealNonceStuck`                                                  | Metrics                            | [RPC outage](#rpc-outage); if gas spiked, wait and watch                                     |
| `SealExecutorRunway`, `SealSpendingFast`, low executor balance    | Metrics, probe                     | Fund the executor; an unexplained drain is a [relayer key](#relayer-key-compromise) incident |
| A pool manager Safe transaction nobody planned                    | Safe notifications                 | [Pool manager signer](#pool-manager-signer-lost-or-compromised)                              |
| A blacklist or freeze naming a SEAL or Aave address               | Chain monitor, user reports        | [Issuer freeze](#issuer-freeze)                                                              |
| An Aave reserve SEAL uses is paused or frozen                     | Chain monitor, Aave announcements  | [Aave pause](#aave-pause)                                                                    |

## Domain or DNS hijack

**Who acts:** the incident lead, the domain owner (registrar account), communications.

1. Confirm from two networks: run the probe with `--manifest` from two places, and resolve the
   names through several public resolvers. A copy that differs from the release manifest is not
   ours, whatever it looks like.
2. Warn users at once, on channels that do not use the domain (message below).
3. Call the registrar's security line. Recover the account, restore the name servers and records,
   apply the registry lock again, and rotate the registrar password and second factor.
4. Ask the certificate authorities to revoke any certificate issued for the domain that SEAL did
   not request (Certificate Transparency logs list them), and check the CAA records.
5. Send users to the IPFS, onion and ENS copies. Relayers keep serving the release they pinned.
6. If the domain cannot be recovered within hours, announce the spare domain, only through the
   channels above and only after two team members have checked it serves the release.
7. Restored: check the served site against the release manifest from several networks before the
   all-clear. The summary gives the window, so users who visited during it can act.

**Tell users:** "sealpool.app is not under our control right now. Do not open it. Do not type your
recovery words, upload a recovery file, connect a wallet or sign anything there. Your funds are in
the pool contract and are not affected. To use SEAL now, open the IPFS copy (CID in our
repository) or the onion address. If you typed your recovery words or uploaded your recovery file
on sealpool.app during [window], create a new account in a trusted copy and move your funds to
it."

## Vercel compromise

**Who acts:** the incident lead, the Vercel team owner.

1. Stop serving a bad copy: roll back to the last deployment that matches the release manifest, or
   take the domains off the project. Offline is better than wrong.
2. Remove members nobody recognises, revoke access tokens and the Git integration, require two
   factors, and review the environment variables; rotate every secret they held.
3. Find the window in the deployment log and compare what was served with the release manifest.
4. Redeploy only from a commit whose build matches the release manifest.
5. If changed code reached users, follow the user steps of the domain runbook.

**Tell users:** "A copy of the app we did not publish may have been served at app.sealpool.app
during [window]. It has been removed. Your funds are in the pool contract and are not affected. If
you typed your recovery words or uploaded your recovery file during that window, create a new
account and move your funds to it. Until we post the all-clear, use the IPFS copy or the onion
address."

## GitHub compromise

**Who acts:** the incident lead, the organization owners.

1. Remove the compromised account. Revoke its tokens, SSH and deploy keys and OAuth grants, rotate
   every Actions secret, and pause Actions while you investigate.
2. Stop builds from the repository reaching users: turn off Vercel's Git deployments, and ask
   relayer and mirror operators not to update their checkouts.
3. Compare `main` with a known-good commit held by another maintainer. Check first the files that
   decide what others run: `releases/` (the site release relayers serve), the deployment
   records and profiles, the workflows, and the Makefile and host setup.
4. Restore `main` to the known-good commit with the owners' agreement, then turn the branch
   protections back on and check them.
5. Tell relayer and mirror operators the verified commit, and resume deployments from it.

**Tell users:** "Our code repository was accessed by someone else during [window]. The app and the
pool were [not affected / affected as follows]. Do not build SEAL from the repository until we
post the verified commit."

## Relayer key compromise

Covers the executor key, the fee and reserve keys, the onion service key, or the whole host.

**Who acts:** the relayer's operator; for the team's relayer, also the incident lead.

1. Stop signing: set `pauseSigning: true` in the service configuration and restart, or stop the
   service. If the host is compromised, take it off the network.
2. From a clean machine, move what the keys control (the executor's ETH, fee notes and the
   reserve) to new keys.
3. Build a new host and run `make init` there for a new executor. Apps discover the new executor
   from `/relay/info`, so they need no rebuild. A new onion key is a new onion address: update
   `onion` in `releases/site/release.json` and announce it.
4. Actions proved for the old executor can only be submitted by it. Users retry them; the app
   proves them again for another relayer or for their own wallet.
5. Write down how the key was taken before the host is wiped.

**Tell users:** "Our relayer at [origin] was stopped because a key may be compromised. Your funds
are not at risk: a relayer cannot change a proof's recipient or amounts. An action you sent through
it during [window] may not have been submitted; if one shows as pending, retry it and the app will
send it another way."

## Pool manager signer lost or compromised

The pool manager Safe admits positions, sets fees within their hard caps (every increase needs
fourteen days' notice), and receives protocol fees. It cannot move user funds.

**Who acts:** the pool manager signers, with the incident lead.

1. **Lost key:** the other owners replace it with a new owner key made in a recorded key ceremony,
   check the owners and threshold on chain, and publish the new owner list.
2. **Compromised key:** the other owners swap it out at once. Review the Safe's queue and reject
   every transaction nobody planned, by executing a replacement at the same nonce.
3. If owners at or above the threshold may be compromised, say so publicly at once. Fee increases
   wait fourteen days, so users can leave before any takes effect; watch the fee and registration
   events and report each one.
4. Publish the owner change with the transaction hashes, so anyone can check it.

**Tell users:** "One pool manager signer key was [lost / exposed] and has been replaced by the other
signers (transaction [hash]). The pool manager cannot move user funds. No action is needed."

## Relayer database recovery

1. Take the affected relayer endpoints out of rotation and stop every executor lane that writes to the affected database. Record the last confirmed block, executor nonce, pending transaction hashes, backup point and the time of the last acknowledged user write. Preserve the private environment, encrypted executor journal and delivery fallback files.
2. Restore the database backup to a fresh PostgreSQL instance. A custom-format `pg_dump` captures one database at a consistent snapshot. Provision the owning and granted roles first. Restore with `pg_restore --single-transaction --dbname <fresh-database> <archive>`. A separate `SEAL_TRANSFER_DATABASE_URL` needs its own backup and restore. If the operator uses WAL archiving, recover to the intended point before admitting traffic. [PostgreSQL backup and restore](https://www.postgresql.org/docs/17/backup-dump.html)
3. Check recovery against independently retained records. Retrieve known encrypted deliveries and account backups, compare their contents, and check open-order status and reservations. Reconcile accepted writes after the backup point with surviving service replicas, clients and the canonical chain. Document any missing interval and affected functions. A chain receipt alone cannot reconstruct an encrypted delivery opening.
4. Keep the old writer fenced. Use the matching executor journal and private configuration, verify the chain and pool pins, and reconcile pending signed transactions and executor nonces before allowing new signatures. Start one recovered lane, check archive health and book reads, then verify a new authorized action before restoring normal traffic. Restore other lanes with their own keys and journals.

### Rehearse database recovery on a fork

The browser sends and collects a payment and makes withdrawals through the Rust
relayer. The drill reads every stored memo through the service and checks its
Keccak hash. It stops the signer, restores the dump to a fresh PostgreSQL
cluster, restarts the service and checks the same memos again. New accounts
then use the restored service. Check account backups, outstanding orders and
operator records separately as described above.

```sh
SEAL_FORK_MIN_PRICE_SECONDS=2100 just full-e2e-test --restore-db hash-based-core.spec.ts
```

Set `ETHEREUM_MAINNET_RPC` to an archive endpoint. The default fork starts at
the latest finalized block. `SEAL_FORK_BLOCK` pins a specific block. Record
the selected block with the results.

Anvil advances its clock while ETH/USD and USDC/USD stay at their original
rounds. The optional `SEAL_FORK_MIN_PRICE_SECONDS` check verifies that
both rounds have enough time left for setup and both browser runs before
starting a new fork. The example asks for 35 minutes. Choose the duration using previous
runs on the same host. If time is short, choose a newer finalized block after
the feed updates. Each wallet quote still uses the normal freshness checks.

## RPC outage

**Who acts:** the relayer's operator.

1. Confirm the provider is at fault: its status page, and the same request through a second
   provider.
2. Point `SEAL_RPC_URL` in the private `.env` at the second provider and restart. Keep a second
   provider's key ready for this.
3. Watch `seal_chain_head_age_seconds` and `seal_rpc_errors_total` return to normal, then adjust
   `SEAL_RPC_RATE` to the new provider's limit.

On the same type of fork, `just full-e2e-test --failover-rpc hash-based-core.spec.ts` exercises the operator switch. Combine `--restore-db` and `--failover-rpc` to test both before the second browser run. A loopback RPC endpoint first serves the working fork, then returns HTTP 503. The drill checks that the relayer reports the missing head, restarts on the other endpoint, verifies the pool and executor, and repeats the browser payment. Both endpoints serve the same Anvil state. Rehearse with the two configured providers on the release host as well.

**Tell users:** "Our relayer cannot reach Ethereum through its provider, so swaps and relayed
actions are delayed. Your funds are safe. The app reads the chain through its own RPC, and the
`seal` command line wallet sends its own transactions without any relayer."

## Issuer freeze

Check the [listing policy](../../seal-pool/packages/contracts/deployments/LISTING.md)
for each mode. For USDC, USDT and EURC, a freeze on the pool can stop idle
payouts. Check Aave payouts, adapter flows and deposits separately before
reporting availability.

**Who acts:** the incident lead, communications; the pool manager signers for any listing decision.

1. Find which address was frozen, and for which token: a user's own address, a SEAL contract, or
   Aave's aToken contract for that token. Each stops different actions.
2. Show the state in the app for that token, and steer affected users to what still works: a
   withdrawal to another address, or a swap into another asset where swaps still settle.
3. Relayer operators stop quoting and filling orders in that token.
4. Contact the issuer through its published process.
5. List no new position in that token until it is resolved.

**Tell users:** "[Issuer] has frozen [token] at [address]. [What still works: withdrawals to
another address / swaps into other assets.] Your other assets are not affected. We are in contact
with [issuer] and will post updates here."

## Aave pause

Aave can pause a reserve (no supply, withdrawal or aToken transfer) or freeze it (no new supply;
withdrawals still work).

**Who acts:** the incident lead, communications; relayer operators.

1. Confirm the reserve's state from Aave's reserve data and Aave's own announcements.
2. Show the state in the app: no deposits into that Aave position, and, while paused, no
   withdrawals or conversions from it. Idle positions are not affected.
3. Relayers need no change: their simulation refuses actions that would fail, so nobody pays for
   them.
4. Follow Aave's governance to the resolution and post it.

**Tell users:** "Aave has [paused / frozen] [asset]. Your [asset] in SEAL's Aave position is safe
and [cannot be withdrawn / can be withdrawn but not added to] until Aave lifts it. Nothing else is
affected and there is nothing you need to do."
