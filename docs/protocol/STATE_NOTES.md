# State & Notes

A SEAL private balance is represented by note openings held by its owner, with commitments recorded in the pool's public append-only Merkle tree. A note represents shares of one registered asset rather than a public ERC-20 balance associated with a user address.

## Commitments and nullifiers

Ordinary notes bind asset identity, value, ownership and private randomness. Pending payments add recipient and refund authority. Spending publishes a nullifier, preventing a second spend without publishing the note opening. An ordinary note's nullifier needs its owner's nullifier key, so whoever chose its randomness (a payer, a depositor, a sponsor) cannot tell when it is spent; a pending payment's nullifier is known to both its sender and its recipient.

Recipient claim and sender reclaim share a nullifier; after the seven-day reclaim delay, whichever valid spend confirms first wins. Commitments remain onchain after spending. The [specification](SPEC.md) defines exact commitments, keys and domains.

## Tree and transitions

SealPool appends commitments to its single depth-32 tree, shared by every position. A deposit and a consolidation each append one leaf. A transact appends three. Each event reports its starting index so a wallet can rebuild the tree and check membership against the pool root.

A transact proof spends exactly two notes and creates three: a payment, the sender's change and a fee note for the relayer. Unused inputs are dummies and unused outputs are zero-share notes, so every transact looks the same. A consolidation merges up to eight notes of one key and one position into one. All of a proof's notes share one position, so one token's shares can never pay for another's. A private transfer moves ownership without moving Aave backing. Withdrawals, fills and conversions pay out publicly, with change returning to private notes.

Aave yield changes the underlying redemption value of shares without rewriting notes. Fee accounting is specified separately in [Protocol Fee Policy](FEE_POLICY.md) and the [specification](SPEC.md).

## Account records and durability

Private openings, recovery records and history are encrypted offchain. Every note secret derives from the recovery words, and each action leaves an encrypted hint on chain, so the words and the chain rebuild everything the account made itself ([Keys and Recovery Hints](KEYS.md)); payments others sent and open intents need their envelopes, a payment file or the encrypted backup. Confirmed receipts and canonical events establish execution; cached balances and UI history do not authorize spending.

[Account State](ACCOUNT_STATE.md) specifies the account document and file, how copies merge across devices, the device vault and the restore. [Transfer Delivery](TRANSFER_DELIVERY.md) explains transport and file fallback. The user restore procedure is [Backup & Recovery](../guides/RECOVERY.md).
