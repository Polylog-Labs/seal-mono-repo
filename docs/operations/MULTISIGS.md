# Pool Manager Multisig

One canonical Safe is the **pool manager**. It administers position admission and capped fees and receives the protocol fees. The intent fill fee launches at 0% and is capped at 0.25%. The optional margin extension has a separate closing fee. Deposits, withdrawals, transfers, conversions and Aave yield carry no protocol fee. Safe **1.4.1** and **1.5.0** are supported, with a threshold of at least two. No SEAL token is required.

The pool manager address is immutable. Owners and the threshold can change through transactions approved by the Safe's existing quorum. Choose and verify owners out of band, keep keys under independent custody and rehearse losing one signer. SEAL verifier routes are fixed permanently.

## Configured pool manager

The [Ethereum](../../seal-pool/packages/contracts/deployments/profiles/ethereum.json) and [Base](../../seal-pool/packages/contracts/deployments/profiles/base.json) profiles pin the same accounts on both networks.

| Role                                    | Address                                      |
| --------------------------------------- | -------------------------------------------- |
| Pool manager and protocol fee recipient | `0x60e30eB6b7144e04C8D1636790f087D6f9Aa108f` |
| Contract deployer                       | `0xDa498a7B790a01628C6b61401118FF25F92Aa1e8` |

Both Safes had the same six owners and a **3-of-6 threshold** at the following blocks. Each Safe has its own nonce and transaction history. Signers must check the chain and the Safe transaction hash separately.

| Chain                                                                               |      Block | Implementation | Singleton                                    |
| ----------------------------------------------------------------------------------- | ---------: | -------------- | -------------------------------------------- |
| [Ethereum](https://etherscan.io/address/0x60e30eB6b7144e04C8D1636790f087D6f9Aa108f) | 26,678,783 | Safe 1.5.0     | `0xFf51A5898e281Db6DfC7855790607438dF2ca44b` |
| [Base](https://basescan.org/address/0x60e30eB6b7144e04C8D1636790f087D6f9Aa108f)     | 73,330,249 | SafeL2 1.5.0   | `0xEdd160fEBBD92E350D4D398fb636302fccd67C7e` |

Both used fallback handler `0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4` and had no modules or guards. The deployment checks verify the proxy and singleton code hashes, version, minimum threshold, modules, guards and fallback handler against the profile. See [Safe’s 1.5.0 registry](https://github.com/safe-global/safe-deployments/tree/main/src/assets/v1.5.0).

Read the owners and threshold from each Safe before activation. An authorized quorum can change them. The deployer can create contracts. Its deployment key alone cannot activate the pool or change the manager.

## Add, remove or replace signers

Safe already implements [adding owners](https://docs.safe.global/reference-smart-account/owners/addOwnerWithThreshold), [removing owners](https://docs.safe.global/reference-smart-account/owners/removeOwner) and replacing them. The existing owners approve a Safe self-call. A new signer cannot grant itself access, and one signer cannot make a change under a 2-of-3 threshold.

## Changing what controls the pool manager

The pool manager **address** is immutable. The contracts only check that a call comes from it, and they pay every collected fee to it. They do not check what that address is or who controls it. Because the address is a Safe, its controllers can change without any SEAL contract change, as long as the Safe's existing quorum approves each step:

- **A governance module.** The owners enable a module, such as a governor contract, that can run Safe transactions after a vote. The owners can stay as a backstop or be removed later.
- **A contract as the only owner.** The owners replace themselves with a governance or timelock contract, at threshold 1. After that, only that contract can act for the pool manager.
- **A new implementation.** The Safe is a proxy. Its owners can point it at different code through a delegatecall, so the address keeps its role but stops being a Safe. This loses Safe's audited code and tooling.
- **Forwarding fees.** Fees land at the pool manager address. A Safe transaction, or a module limited to that call, can forward them to any other contract, such as one that distributes them.

Whoever controls the address can add positions and set intent fill and optional margin closing fees within the 25 bps cap, with 14 days’ notice for increases. Receiving fees cannot be separated from these powers without a contract change. Even under different control, the pool manager still cannot move user funds, pause anything or change the SEAL contracts. A governance contract that can be captured by a vote should sit behind a timelock.

Deployment and monitoring (`scripts/lib/deploy-chain.ts`) currently reject a pool manager Safe with modules, guards, a threshold below two or an unpinned singleton. Adopting any of the options above means updating those checks and this page in the same change.

## Optional margin fees

Each [adapter deployment](../../scripts/deploy/README.md#optional-margin-and-looped-yield) creates its own `MarginFees`. Both margin and looped yield start at 2 bps (0.02%) on gross collateral withdrawn. The Safe can call `scheduleFees(privateBps, publicBps)` on that contract. The first argument covers SEAL funding and the second covers wallet funding. Both are capped at 25 bps.

Decreases take effect immediately. Increases require 14 days, then anyone can call `activateFees()`. Check the current rates and `readyAt()` before scheduling. A new schedule replaces the pending pair and the Safe can cancel it with `cancelFees()`. Existing positions keep the fee contract of the adapter that opened them. Claims use `claimFees(token)` on each adapter.

## Fee collection

Anyone can trigger accrued fee collection, but the recipient is always `POOL_MANAGER()`. Claims cannot redirect funds or sweep user backing. A failed fee transfer rolls back the claim without blocking user exits.

There is no separate fee-recipient argument, getter or rotation function. A deployment record and its verified source inputs describe the contracts deployed at that address; editing a network profile does not change their onchain behavior.
