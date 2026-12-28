# Risks & Security

SEAL relies on smart contracts, cryptography, a trusted app build and recoverable private account data. Losses or blocked access are possible. The [Ethereum and Base pools](../protocol/DEPLOYMENTS.md#mainnet) accept deposits for registered positions. The hosted wallet uses Sepolia. Check the chain ID as well as the pool address because both mainnets share the same address.

## Contracts and dependencies

A flaw in SEAL contracts or its proof system could permit invalid spending or prevent exits. Aave lending assets depend on reserve solvency, available liquidity and token behavior. Swaps and limit orders need a solver and route liquidity to fill; an order can expire unfilled. Tokens can depeg, freeze transfers or introduce other restrictions.

Formal verification is in progress: Lean proofs check selected pieces of the circuits and contracts, but no funds property is yet proven end to end for the deployed contracts. See [Security Model](../security/SECURITY.md#contract-and-backing-risks).

There is no guarantee of principal, yield or immediate withdrawal. An impaired lending market or token restriction can prevent underlying withdrawals; the protocol cannot make an insolvent market whole.

## Governance

The pool manager is fixed at deployment. It can add assets and set the intent swap fee within a 0.25% cap. The rate starts at zero and an increase requires 14 days’ notice. The pool manager receives the intent fees. Deposits, withdrawals, transfers and conversions carry no protocol fee, and Aave yield goes to your notes in full. The pool manager cannot pause user assets or intent fills, upgrade the contracts or recover assets administratively. Asset admission and fee changes affect availability and economics.

The pool manager's address is fixed, but not who controls it. It is a multisig, and its signers can hand control to a governance contract or forward the fees elsewhere. Whoever controls it has the same limited powers listed above.

SEAL proof verification is fixed at deployment. A future proof-system change requires a separately deployed version and reviewed client. A fixed verifier can still be faulty.

## Browser, keys and backup

Use the genuine app site and lock the account when you leave a device. Hiding a balance is not locking the account. Malware, a malicious app build or lost private data can compromise funds.

Your account is 24 recovery words. Keep the [recovery file](RECOVERY.md) that holds them offline: anyone with it controls your funds. The words restore your keys and the funds the chain records for you. Payments others sent you come back from your encrypted backup, which the words open, or from the sender's payment file. The device password unlocks only one browser's copy. Nobody, including the SEAL team, can recover an account whose words are lost. Your wallet's seed phrase is not your SEAL account and cannot restore it. Archives, RPCs, order hubs, solvers and intent services can fail or become unavailable. The [Status page](APP_TOUR.md#status) shows the state of the services the app uses.

## Privacy limits

Deposits, withdrawals, swaps and transaction metadata remain observable. Intent services do not guarantee anonymity. Read the canonical [Privacy](PRIVACY.md) guide and the technical [Security Model](../security/SECURITY.md).

[Legal & Risk Information](../security/LEGAL.md) remains available separately.
