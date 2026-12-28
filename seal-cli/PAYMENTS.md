# SEAL Payments · merchant checkout design

**Recommendation.** Give a merchant one invoice API, with push payments as the
baseline. Make the one-signature option prominent when the wallet, issuer and
facilitator support it. Offer **Pay from SEAL** for customers who already have
private funds. Keep collection, private credit and order delivery independent.

The [fork test](../scripts/tests/integration/seal-payments-fork.ts) demonstrates
both public payment methods and recovery of the resulting private credits.
It uses the [factory](../seal-pool/packages/contracts/src/contracts/seal/deposit-addresses/SealDepositAddressFactory.sol)
and [relayer](../intent-service-rs/src/runtime/deposit_sweeps.rs). The app also
supports [direct private payments](../docs/guides/SEND.md). The invoice
API, merchant dashboard, SDK and fulfillment service below need implementation.
The [hosted wallet](https://docs.sealpool.app/deposit/) uses Sepolia test tokens. Start with a
local fork, then an explicitly supported test deployment.

## What works today

`just test-seal-payments-fork` creates two 100 USDC orders on an isolated
Ethereum fork. One customer sends an ordinary transfer. A new customer with
USDC and zero ETH signs a one-use authorization and a funded facilitator
submits it. The test checks the issuer's token domain, replay rejection,
order mismatches, a late payment and a third identical transfer to the first
address. It verifies the exact idle credits in a wallet rebuilt from the
merchant's words, then separately approves an Aave conversion of one credit.
The authorization is a test client, without a production signing endpoint.

Pass `--trade` to use two 5,100 USDC orders with a local private maker.
The test exchanges the rounded amount from the second credit for WETH,
checks both legs of settlement and withdraws only the proceeds to a
fresh address. The larger test amount covers the maker's costs on this
fork. Add `--browser` to inspect balances and a second CLI process's
order creation and cancellation in a local read-only browser.

1. On a supported test deployment, use [deposit address review and
   registration](README.md#receive-test-tokens-from-another-wallet) for an
   unused USDC index. Require a current watch and a `fundingRequest`. Reserve
   the address for exactly one order. An empty balance cannot prove no one
   else has already been issued this address.
2. Save `data.invoiceTerms` alongside the authenticated customer, order and
   resource. Use a trusted chain head at issuance as the exclusive
   `afterBlock` lower bound, at least as recent as the block in the template.
   Shorten the exclusive `expiresAt` Unix deadline to the checkout window.
   Keep it within the watch lifetime. Issue the payment instructions only
   after storing the order. The service must pin the deployment and token.
3. The server supplies the saved terms and its own confirmation policy. A
   customer may supply a hash. The server checks its own RPC. Run
   `seal --json invoice verify --terms ORDER_FILE --transfer TX_HASH --confirmations COUNT`.
   Use `--terms -` for private input from a pipe. Add `--payer ADDRESS`
   if the sending account is known. For a sponsored transfer, this is the
   token sender, which can differ from the transaction submitter.
4. Only a successful reply with `data.confirmed` true meets the stored
   gross terms. Deduplicate `eventId` (chain, transaction, log index) and
   the order in one durable transaction. Grant the entitlement at most once.
   The verifier is stateless and works without a wallet. It cannot tell
   whether the caller owns the order or whether service has been delivered.
5. Keep `privateCredit` separate. Only the merchant wallet should check
   `deposit-address status` with the original transfer hash and reconcile
   the recovered net shares, fee and leaf. Two transfers through the same
   address can yield the same commitment at different leaves. Neither a
   second payment nor a delayed sweep should create a second entitlement.

## What a customer sees

A service offers one report for **12.00 USDC**. The payment sheet shows the
verified merchant origin, report, total, network, accepted token, time left,
who pays gas and what will be visible. A single primary button follows the
customer's selected funding source.

| Customer                  | Action                                                                | Observable payment                                                                                                     | Merchant evidence                                                                                                                |
| ------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Public wallet or exchange | **Send 12 USDC**. Copy the address, scan a QR or open the wallet.     | The transfer to an invoice-specific EVM address and the sweep are public.                                              | Canonical token transfer to the exact address, followed independently by the private credit.                                     |
| Supported USDC wallet     | **Sign once to pay 12 USDC**. The merchant's facilitator pays gas.    | The same public transfer, plus its authorization.                                                                      | The same transfer check. A signature or successful simulation alone never delivers the report.                                   |
| Funded SEAL account       | **Pay privately from SEAL**. Review a direct payment to the merchant. | The public chain records settlement. The parties know the invoice details. Timing and service metadata remain visible. | The merchant's receiving client checks the exact private output and its inclusion. No public invoice address or sweep is needed. |

A deposit address gives a public payer a familiar way to fund a merchant's
private balance. Calling this an anonymous purchase would mislead customers.
Even fresh addresses can be linked by the merchant, the service watching them
or other metadata. Explain this before confirmation. See
[SEAL privacy](https://docs.sealpool.app/privacy/) and
[deposit addresses](https://docs.sealpool.app/deposit/#deposit-addresses).

**Keep one checkout open.** Show Waiting for payment → Confirming → Paid →
Report ready. A reload restores that same checkout. Once funds are observed,
replace the payment button with a receipt and a status check. If delivery is
delayed, offer **Get my report** again using the original order. A merchant
also sees gross payment, fee cap, actual fee, net private credit and any
sweep problem. Customers should never have to watch a sweep to find out
whether they owe a second payment.

## One invoice and three payment methods

### 1. Push to a unique address

Start with native USDC on one supported deployment. The merchant-controlled
wallet prepares a batch of unused **idle** deposit addresses with unique
derivation indices. It sends only the public terms and a local opaque
reference to the merchant's backend. The backend verifies the configured
factory, chain, token, terms and address, registers the watch, checks it is
active and allocates exactly one address to the invoice. An existing token
address from the consumer UI is reusable. Reusing it for multiple orders
makes equal amounts and simultaneous payments ambiguous.

- Allocate once in a transaction with a unique constraint on chain, factory
  and address. Never recycle an expired address. Back up the high-water
  index, assigned addresses and order mappings. The words recover received
  notes, not the order database. The wallet must support restoring large
  batches beyond the consumer app's search window.
- Let a hosted store keep an inventory of public addresses. A storefront
  never needs spending keys, recovery words, a rescuer key or a viewing key.
  Refill inventory on the merchant's trusted device. Watch registered
  addresses for late deposits even after the checkout's expiry.
- Provide checksummed address, amount in tokens and integer base units,
  network and token contract. Offer a chain-specific [ERC-681 payment URI](https://eips.ethereum.org/EIPS/eip-681)
  when supported, with copyable fields as a fallback. A pasted hash only
  speeds up lookup. The merchant independently verifies the transfer.
- Record the transfer before the sweep. A sweep moves the entire bound
  balance and can combine several transfers. Its fee applies to that sweep.
  The [factory's `Swept` event](../seal-pool/packages/contracts/src/contracts/seal/deposit-addresses/SealDepositAddressFactory.sol)
  alone cannot prove a particular customer paid the right order.

#### What limits checkout volume

The current consumer relayer is a constraint for a store. In a local fork
test, registering two different 100 USDC addresses a few seconds apart
returned HTTP 429 for the second. The [write cooldown](../intent-service-rs/src/transport/api.rs)
is 15 seconds. The [default sweep policy](../intent-service-rs/src/config.rs)
permits 20 new addresses per client per UTC day, 10,000 active watches
across clients, a 30-second poll interval, 24 hours for unfunded watches
and 30 days for funded ones. An unfunded watch can be evicted under capacity
pressure. A registration response is a snapshot.

For a pilot, maintain a small, replenished inventory of unused addresses.
Recheck each watch at allocation. Put a stock limit on open invoices and
show **Checkout temporarily unavailable** before exposing an unwatched
address. Monitor issued addresses for late funds even if the watch expires.
The consumer recovery window covers five unused indices past the last
finalized use. Back up outstanding terms before handing out any address.
The current CLI keeps new addresses within that window.

For higher volume, run a dedicated merchant collection service. Ingest
public terms in authenticated batches, reserve capacity per merchant,
and monitor transfers independently of sweep polling. Quote a sustainable
minimum for each asset and fund the sweeper's gas budget. Make backlog,
expired watches, depleted inventory and failed reconciliation visible to
the operator. Keep the general-purpose relayer's public quotas intact.

### 2. Authorize a single transfer

Support [x402 v2](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md)
for API clients that already implement it. Return an HTTP 402 challenge with
the exact invoice address as `payTo`. Use the
[exact EVM scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md)
and a supported token's `transferWithAuthorization`. The same invoice works
with an ordinary transfer. A plain wallet transfer is a SEAL checkout option,
outside the standard x402 exact signature flow.

- Pin the chain and [issuer's native USDC contract](https://developers.circle.com/stablecoins/usdc-contract-addresses).
  Check the token's actual domain and supported methods on that deployment.
  The user signs once for this payer, recipient, exact value, validity window
  and unique nonce using [ERC-3009](https://eips.ethereum.org/EIPS/eip-3009).
  The merchant verifies the signed fields against the stored order, checks
  the wallet and token are compatible, simulates and submits through a
  facilitator. A merchant cannot choose a different payout address or larger
  amount from these signed terms.
- Use the standard token transfer directly into the invoice address. The
  factory's current sweep has no authorization callback. A future atomic
  wrapper would need its own review of the payee-bound
  `receiveWithAuthorization` flow. A payee must call that method itself.
  [ERC-2612 permit](https://eips.ethereum.org/EIPS/eip-2612) grants an
  allowance and is insufficient evidence of payment. Avoid broad allowances
  and standing debits for this one-off purchase.
- A nonce protects a transfer. It does not bind the order, customer session
  or requested service. Bind those on the server. Keep signatures out of
  logs, analytics and URLs. A signed authorization may remain usable until
  expiry. If the result is uncertain, reconcile the original nonce and
  transaction before requesting any new payment. Disable competing routes
  while an authorization is live, and handle a late push as an exception.
- Treat the [payment identifier](https://github.com/x402-foundation/x402/blob/main/specs/extensions/payment_identifier.md)
  as a retry key scoped to the authenticated client and request. Verify
  settlement separately. Return the original result to the same authorized
  client on retry. Never grant access to a bearer of a public transaction hash.

### 3. Receive a private SEAL payment

Build a merchant receiving client over [SEAL direct payments](https://docs.sealpool.app/send-receive/).
Start with a merchant-owned process that can verify the delivered payment
opening against the intended recipient, network, pool, idle position, integer
shares and canonical chain commitment. The existing [import path](src/ops.rs)
is a starting point. A memo, pending note or customer screenshot cannot mark
an invoice paid. A reclaimable payment requires a confirmed claim first.

Bind the invoice to a unique expected payment before accepting it. Use a
merchant-issued per-invoice receiving request verified by the local client.
If the current direct-send format cannot authenticate that binding, extend
the receiver protocol before enabling this rail. In particular, a shared
SEAL address and two equal payments cannot identify two customers. Consume
each output only once by chain, pool and leaf index. Save the receipt and
opening in the merchant's encrypted account backup. Support redelivery of
the same payment when the memo is late. Never ask for a second payment to
repair delivery.

## Service boundary

The checkout can be embedded in a website or used headlessly by an agent.
Keep the same authoritative state for both.

| Proposed interface                                                     | Result                                                                                                                                                      |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/invoices` with merchant authentication and `Idempotency-Key` | Order reference, resource digest, integer amount, asset, chain, expiry, supported methods and checkout URL. Retries with different terms return a conflict. |
| `GET /v1/invoices/{id}` with scoped checkout access                    | Current payment status, safe next actions and receipt if paid. Exclude account history and unrevealed private material.                                     |
| `POST /v1/invoices/{id}/authorize`                                     | Submit one signed payment for the stored terms. Return the same attempt on replay. A pending response includes its durable ID.                              |
| `GET /resource` or an authenticated API request                        | Return 402 when payment is required. Release the original resource only to its authorized customer after settlement.                                        |
| Signed webhook and merchant status read                                | Deliver `invoice.paid`, `invoice.credited` and `invoice.exception` independently. The service can also poll.                                                |

Store at least four independent facts per order.

| State          | Evidence and action                                                                                                                                                                                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Payment        | `open → observed → confirmed`, plus expiry or exception. Verify a successful canonical receipt and the [ERC-20 Transfer](https://eips.ethereum.org/EIPS/eip-20) emitted by the exact token on the selected chain, recipient and amount. Persist block hash and a unique event key of chain, transaction hash and log index. Do not rely on address balance deltas. |
| Private credit | `awaiting_sweep → swept → credited`. Check factory, account, gross, fee, commitment, pool deposit and the corresponding wallet credit. Only idle custody is allowed. A lending reserve may freeze or hit its supply cap between payment and sweep. Earning requires a separate owner-approved conversion.                                                          |
| Fulfillment    | `withheld → ready → delivered`. After the merchant's configured acceptance threshold, record `paid` and enqueue one fulfillment event in one database transaction. Give the downstream service the invoice ID as its idempotency key. Cache or regenerate the same authorized result.                                                                              |
| Exceptions     | `short`, `overpaid`, `late`, `duplicate`, `wrong_asset`, `reorg`, `sweep_delayed`. Preserve evidence, show an actionable status and route ambiguous cases to review. Avoid automatic refunds to a sender address that may belong to an exchange.                                                                                                                   |

For an inexpensive digital good, a merchant can accept the confirmed gross
transfer and bear the sweep delay and fee risk. For irreversible high-value
goods, require finalized settlement and optionally the verified private credit.
Configure policies per chain. [Base confirmation stages](https://docs.base.org/base-chain/network-information/transaction-finality)
and [Ethereum finality](https://ethereum.org/en/developers/docs/consensus-mechanisms/pos/)
differ. Recheck canonical block hashes before fulfillment. On a reorg,
retract unsettled evidence or escalate a delivered order. A browser redirect
is never authoritative.

Follow [Stripe's fulfillment guidance](https://docs.stripe.com/checkout/fulfillment)
for concurrent deliveries. Persist an outbox, retry signed notifications
with stable event IDs, validate signatures over raw payloads and reject
stale deliveries. Fetch the authoritative invoice on unexpected ordering.
The goal is one service entitlement even when [webhooks](https://docs.stripe.com/webhooks)
arrive several times.

## Economics and rollout

A new recipient may require deploying a proxy during the first sweep.
Measure the [first and subsequent sweep costs](../docs/hash-based/SPEC.md)
on the actual network. A signature can move the gas cost to the facilitator,
and the sweep still costs gas. A fee cap can make a small transfer
uneconomic to sweep. Show minimum viable amount, merchant net and
sponsorship before offering a method. For low-priced API calls, start
with one top-up and a metered service balance, or a private SEAL payment.
Disclose the service's custody of any prepaid credits.

For a 12 USDC order swept alone with the current 2% and 3 USDC caps,
the maximum sweep fee is 0.24 USDC and the merchant receives at least
11.76 USDC if swept. If that fee cannot cover execution the transfer may
stay at the address. A facilitator's authorization cost is separate.
For a 0.01 USDC API call, the cap is only 0.0002 USDC. Benchmark both
transactions before advertising per-call settlement.

1. **Merchant pilot.** Local fork, native USDC, unique addresses, push,
   polling and a durable entitlement. Replay two simultaneous equal-price
   orders. Test an expired watch, failed sweep, overpayment, wrong network,
   a reorg and a delayed webhook. Verify the customer is charged once and
   the merchant can recover the exact idle credit after restoring.
2. **Sponsored checkout.** Add one-time authorizations and the x402
   adapter. Exercise a lost response, cancellation before signing, late
   authorization, nonce reuse, unsupported smart wallets and competing
   payment methods. Use a compatible transfer method or offer push when
   the token cannot validate a contract wallet's signature.
3. **Private rail.** Validate invoice binding and portable receiving state
   between web and CLI before offering Pay from SEAL. Exercise a missing
   memo, an unclaimed payment, repeated openings and a restored receiver.
4. **Product surface.** Add a Payments view for merchants and `seal invoice
create`, `show`, `wait` and `list` using the same API. Measure time to
   confirmed payment, time to service, time to private credit, net cost per
   order and cases requiring manual review. Keep these separate from
   ordinary person-to-person `seal payment` actions.
