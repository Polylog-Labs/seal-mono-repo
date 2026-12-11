# Contracts

| Contract | Responsibility |
| --- | --- |
| SealPool | Registers positions, accounts for idle and Aave assets, and verifies deposits, private spends, consolidations and batches. |
| BatchSettlement | Checks the batch statement and settles its verified actions. |
| DepositAdapter and SealDepositAddressFactory | Support sponsored deposits and deposits sent to a dedicated address. |
| ConvertAdapter | Converts between listed positions. |
| IntentAdapter and SealRouteSolver | Validate order terms and execute fills. |
| RfqAdapter | Settles the two legs of a private quote atomically. |
| CallAdapter | Executes a proof-bound external call and enforces the specified return terms. |

The [contract sources](../../seal-pool/packages/contracts/src/contracts/seal/) define the entry points. The [SDK ABIs](../../seal-pool/packages/sdk/src/abi/) are exported from the Solidity build.
