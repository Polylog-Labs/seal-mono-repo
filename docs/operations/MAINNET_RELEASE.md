# Ethereum mainnet deployment

This checkout supports a local mainnet fork through `just dev-fork`. The hosted production build requires a reviewed deployment. The development wallet fork uses its own chain ID, contract addresses and verifier configuration.

For rehearsal, run the [fork wallet tests](../../scripts/tests/integration/stark-sdk-fork.ts) and [relayer settlement tests](../../scripts/tests/integration/relayer-seal-fork.ts) against the deployment being evaluated. Record its chain ID, pool, verifier and adapter addresses, runtime hashes, deployment block, and settlement receipts before publishing a network configuration.

## Opening deposits

Deploy the pool with the Ethereum profile's `authorities.poolManager`. The shared deployer verifies the Safe before sending the first transaction, reads back `POOL_MANAGER()` after creating the pool and leaves every position unlisted. Record the pool address, deployment block, runtime hash and manager readback in the release manifest.

After the release owner approves activation, prepare the unsigned Safe Transaction Builder file using the reviewed configuration containing the `sealPool` record. Set `ETHEREUM_MAINNET_RPC` to the Ethereum read RPC or use the profile's public endpoint.

```sh
node --experimental-strip-types scripts/deploy/ethereum-listings.ts --deployment "$reviewed_config" > launch-positions.json
```

Import the file into the configured Safe. Compare the chain, pool address and each token and mode against the approved Ethereum profile. ETH uses the zero address. WETH has its own idle position. The Safe signers authorize the batch, and deposits open when it executes. Record the Safe transaction hash, execution receipt and each `PositionRegistered` event in the release manifest.

`just test-seal-fork` rehearses the deployment and Safe activation on a local chain-1 fork. The rehearsal at Ethereum block 26,607,324 exercised seven listings with simulated owner approvals. Replay it with `just test-seal-fork --block 26607324` using an RPC with state at that block. The test writes its results to `.local/seal-pool-fork/deployment.json`. [Fork listing receipt and deposit transactions](evidence/ethereum-pool-activation-fork.json).

## Candidate manifest

Source candidate `7991d5cb9b67344aded78a43bc5f33c0ba6009cf` from `origin/main`.
Staging is Ethereum Sepolia (11155111). The mainnet target is Ethereum (1).
The staging inventory comes from the [deployment journal](../../config/sepolia/deployment-receipts.json),
the [app configuration](../../config/sepolia/testnet-config.json) and the
[relayer pins](../../config/sepolia/relayer-pins.json). Every contract row uses
the journal's `codeHash` as its staging Keccak-256 pin. The mainnet addresses,
route configuration and expected runtime hashes are pending deployment.
The candidate uses the sixteen-slot root for batches of one to sixteen. Sepolia
still lists the earlier eight-slot deployment, whose addresses are recorded for
staging only. The Sepolia journal predates the candidate's batch settlement update.

| Contract | Sepolia address | Sepolia candidate evidence | Mainnet |
| --- | --- | --- | --- |
| SepoliaAaveV3 | `0x4B0fAB823850f2B52b2D000A675b4741dA3472e4` | Missing evidence | Pending deployment |
| SepoliaAToken USDC | `0x71c3eB7577F43Dc027E8847191069567467605C5` | Missing evidence | Pending deployment |
| SepoliaAToken USDT | `0x5FEb774680d9D80Db0209082185BF8f26D9863D8` | Missing evidence | Pending deployment |
| SepoliaAToken WETH | `0x13647fC3BfC097bF199ba4fe99FD302e977cc688` | Missing evidence | Pending deployment |
| SepoliaAToken DAI | `0x93AD3f53aE22Ca816A9f1b06de7233AEFf414a29` | Missing evidence | Pending deployment |
| SepoliaAToken WBTC | `0x495d987cE8e6171662a9D5D5Fb87406CD55dF126` | Missing evidence | Pending deployment |
| Poseidon1KB16 | `0xa13E0EE73c4d6753d85d3e18ce18F4f1465Ae019` | Missing evidence | Pending deployment |
| TransactP100TData | `0x489EB799dAF86bc82738e6C206Bff3794Be3d1D8` | Matched | Pending deployment |
| TransactVerifierP100T | `0xb3F17ec462c109648eFc0fA4BD98728dc30521a4` | Matched | Pending deployment |
| TransactConstraintsP100T | `0xED705d547C7cFf6B55dC850099aFe9E85c77C815` | Matched | Pending deployment |
| ConsolidateP100TData | `0xccc642dFd65f14eFd7F7CB17532Aa7b815049D6a` | Missing evidence | Pending deployment |
| ConsolidateVerifierP100T | `0x749839EC92c0ca46281fa8F52010eEF5F9F9c026` | Missing evidence | Pending deployment |
| ConsolidateConstraintsP100T | `0xcd8909263370A5ef147798792a0003Ca21e67fa7` | Missing evidence | Pending deployment |
| RootTransactP100Data0 | `0xc4e02FcaCcC694A83528769E407757987c2cA4cd` | Missing evidence | Retired from candidate |
| RootTransactP100Data1 | `0xc33aC8556b99bcBb15CD7c45172E8ab063C0c592` | Missing evidence | Retired from candidate |
| RootTransactP100Data2 | `0x1bE9F4410A8Ea5443CF3978a73438E8c795C0cE4` | Missing evidence | Retired from candidate |
| RootVerifierTransactP100 | `0xe438AD776Fac8196615Bd72c103bAbEf5Bdc9510` | Missing evidence | Retired from candidate |
| RootTransact16P100Data0 | `0x272FCFA9F9293d89c065d5723C85128A23C2FE1e` | Missing evidence | Pending deployment |
| RootTransact16P100Data1 | `0x582f07a3889865f6f03e711fDA564b4a905Bdc2F` | Missing evidence | Pending deployment |
| RootTransact16P100Data2 | `0xCF44254B9cC1F5E9973500703368576C8AAe3444` | Missing evidence | Pending deployment |
| RootVerifierTransact16P100 | `0x7ef017559822c77De5F6830bE90BEA7b9c03E479` | Missing evidence | Pending deployment |
| BatchSettlement | `0xCA4dFBd2D6F90d2aB05790ecD823d4F538D5f8e2` | Missing evidence | Pending deployment |
| SealPool | `0xbcEFEEDcb823657253869351ce5D1aA89B31FA8a` | Missing evidence | Pending deployment |
| IntentAdapter | `0x8654F52CfD09eF2123e4d710bdf8Db7eC105d3EB` | Missing evidence | Pending deployment |
| RfqAdapter | `0x76AE1140835c81E1Ec5A73a566091754B0EFA639` | Missing evidence | Pending deployment |
| DepositAdapter | `0x624E309b6788A40530169B5448952f86b20D355C` | Missing evidence | Pending deployment |
| CallAdapter | `0xC5E42E645E317CBEE1F832568ecBFa717DB81a26` | Missing evidence | Pending deployment |
| ConvertAdapter | `0x0B68C06046CC41e5700C943e3ceA0b44a32E6c6c` | Missing evidence | Pending deployment |
| SealRouteSolver | `0xe1Fa7bfDc36F49EB86A9BEA7041e5Ad57CE0D9a6` | Missing evidence | Pending deployment |
| SealDepositAddressFactory | `0xcC96dE4cD7acF783FeD403D760f163A42F630942` | Missing evidence | Pending deployment |
| SealDepositAddress | `0xf835D76cff22b4ea38B2Cb2E08c3e7aaD4328184` | Missing evidence | Pending deployment |
| RfqCalldata | `0xCE20A4de71E9CDDcCbE5657f4AA7CeF8850c6F78` | Missing evidence | Pending deployment |

The additional Sepolia solver dependencies below use the relayer's `codeHashes` pins.
The [position profile](../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json) defines the allowed targets.

| Contract | Sepolia address | Sepolia candidate evidence | Mainnet |
| --- | --- | --- | --- |
| Swap router | `0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E` | Missing evidence | Pending deployment |
| Swap quoter | `0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3` | Missing evidence | Pending deployment |
| Mock market router | `0x3e349b5A0995fC94C6f770c84cAdB5cAe21e237a` | Missing evidence | Pending deployment |
| Mock market quoter | `0xbAb3De14F82FB115981C906cB86362Aa9e46B172` | Missing evidence | Pending deployment |
| Extra allowed target | `0x1B0Ef476b5aCD5ec4635228A7d7967961a0e3F33` | Missing evidence | Pending deployment |
| Extra allowed target | `0x3852DaD5e08a355dF96c6ebD67a3Ce005203540C` | Missing evidence | Pending deployment |
| Extra allowed target | `0xb7a68DA0A884E7cA82237EA370f529313e1b9B48` | Missing evidence | Pending deployment |

| Artifact | Target | Expected hash source | Staging | Mainnet |
| --- | --- | --- | --- | --- |
| `pkg-threads/seal_wasm.js` | Browser WASM package | [Prover manifest](../../releases/prover/seal-wasm/manifest.json) SHA-256 | Candidate files matched, served files missing evidence | Served files missing evidence |
| `pkg-threads/seal_wasm_bg.wasm` | Browser WASM package | [Prover manifest](../../releases/prover/seal-wasm/manifest.json) SHA-256 | Candidate files matched, served files missing evidence | Served files missing evidence |
| `pkg-threads/snippets/wasm-bindgen-rayon-38edf6e439f6d70d/src/workerHelpers.js` | Browser WASM package | [Prover manifest](../../releases/prover/seal-wasm/manifest.json) SHA-256 | Candidate files matched, served files missing evidence | Served files missing evidence |
| `pkg/seal_wasm.js` | Browser WASM package | [Prover manifest](../../releases/prover/seal-wasm/manifest.json) SHA-256 | Candidate files matched, served files missing evidence | Served files missing evidence |
| `pkg/seal_wasm_bg.wasm` | Browser WASM package | [Prover manifest](../../releases/prover/seal-wasm/manifest.json) SHA-256 | Candidate files matched, served files missing evidence | Served files missing evidence |
| Hosted web bundle and proof workers | Sepolia / mainnet web build | SHA-256 of emitted assets from the candidate build | Missing evidence | Missing evidence |
| `seal-intent-service` | Native relayer host, locked release build per [setup](../../intent-service-rs/SETUP.md) | Candidate and installed executable SHA-256 | Missing evidence | Missing evidence |
| `seal` | Native CLI installed alongside relayer when present, per [launcher](../../intent-service-rs/run.sh) | Candidate and installed executable SHA-256 | Missing evidence | Missing evidence |
| `seal-stark` | Native batch checker and prover for relayer settlement | Candidate and configured executable SHA-256 | Missing evidence | Missing evidence |
| `root16.key` | Sixteen-slot aggregation key | Candidate fixture SHA-256 `d02c4f8abedbe7cdde22bedc8b9ad964a42c8ba6ffee5e9afc41e1d947291236` | Installed key and verifier linkage missing evidence | Installed key and verifier linkage missing evidence |

### Direct P100T transact on Sepolia

Read-only calls used finalized block **12,314,687** (`0xbbe83f`) with hash
`0x63a0168bd53fc653b378dbb2b3de22c7f42b97b57b42e759510e754a9ec11403`.
`DATA()` returned `0x489EB799dAF86bc82738e6C206Bff3794Be3d1D8` and `OOD()`
returned `0xED705d547C7cFf6B55dC850099aFe9E85c77C815`. Both match the journal.

| Creation receipt | Block | Transaction | Block hash |
| --- | --- | --- | --- |
| Data | 12,308,205 | `0x2e410a0fc6505da91801d65f133d87775b5d97a97b73cfa63755c31b4d35a6c1` | `0x62028365828076c2b19f17a3783d6ed99eb51bcf15b60395c8fe54855f9e1ba2` |
| Verifier and nested constraints deployment | 12,308,206 | `0x5fdaca9d8ab504e1b15d10e42aea7f5888dd04aa2269bf7bfb35558327e14e33` | `0xfdb7b087f8bf0ad8241af2f1e589ed45cb8aba39053dcc98bf23cfc848f10d56` |

Both top-level receipts reported success and the expected creation address.
The constraints address matches the verifier's first CREATE address (nonce 1),
the journal's shared transaction and the finalized `OOD()` result.

| Runtime | Bytes | Keccak-256 (chain, journal and candidate) | Result |
| --- | ---: | --- | --- |
| TransactVerifierP100T | 18,115 | `0x0ebc4d09400694512b88023ae9b18cb2a3f8b21cf8b3e504765257b682561399` | Matched |
| TransactP100TData | 22,257 | `0x5a0e5ac3cec7a28b7ce8f4713363940c0ae69fbcfbc10a161a8e46ce767d6e73` | Matched |
| TransactConstraintsP100T | 22,364 | `0xbbe0477b68ec7fcacbdc9d8ff6dcef9b81ef4ae80c72247fb72121562d59be63` | Matched |

The [comparison script](../../scripts/hash-based/compare-transact-runtime.py)
checks all three runtime lengths and hashes. It executes the compiled data constructor
in a local Anvil call and patches the verifier and constraints
artifacts at the compiler's named immutable references using the journal addresses.
Forge 1.5.1 uses the candidate [compiler profiles](../../seal-pool/packages/contracts/foundry.toml),
with solc 0.8.36, Cancun, and no CBOR metadata. The verifier and constraints use
via-IR with 500 optimizer runs. Run the build and replay from the
repository root, with Node 24 and Forge 1.5.1 on PATH and an approved read-only
Sepolia RPC exported as `ETHEREUM_SEPOLIA_RPC`. Use an RPC with state at the
recorded block for exact replay. Omitting the block argument measures a fresh
finalized block and prints the new block reference.

```sh
node scripts/build/link-workspace.ts
npm --prefix config/npm ci
node scripts/build/solidity-deps.ts
(cd seal-pool/packages/contracts && forge build)
node scripts/build/release-stark-prover.ts --check
anvil --host 127.0.0.1 --port 18545 --hardfork cancun --gas-limit 100000000 &
anvil_pid=$!
trap 'kill "$anvil_pid"' EXIT
until cast chain-id --rpc-url http://127.0.0.1:18545 >/dev/null 2>&1; do
  kill -0 "$anvil_pid" || exit 1
  sleep 1
done
python3 scripts/hash-based/compare-transact-runtime.py 0xbbe83f
```

### Open formal-verification assumptions

Formal verification does not gate launch. The release owner has yet to record a
disposition for these open proof obligations.

| Issue | Open obligation on this candidate |
| --- | --- |
| #628 | Production AIR evaluation and compiled verifier refinement, including the remaining transcript and FRI execution paths. #626 covers the packed Yul decoder under its stated premises. |
| #629 | Whole-tree extraction and adaptive Fiat–Shamir reduction with shared refills, grinding and recursive composition. The interactive accounting does not establish a concrete forgery bound for the deployed tree. |
| #630 | Implementation-to-model refinement for deployed custody routes, and constructive operator-independent exit under explicit verifier, chain, witness and liquidity premises. |
| #631 | ChaCha12 advantage and joint simulation of salted commitments, adaptive challenges and openings under implemented randomness, including repeated proofs and aggregation. |

### Resumable Ethereum deployment

Build the reviewed checkout with `just build-contracts`. Set `ETHEREUM_MAINNET_RPC` to the endpoint being rehearsed and run `node --experimental-strip-types scripts/deploy/ethereum.ts`. This reads the Safe and dependency pins and prints the source and artifact SHA-256 identifier. For a loopback Anvil fork, use chain ID 1, add `--fork --budget <total-ETH> --max-gwei <per-gas-cap> --directory <private-run>`, and repeat the same command to resume. The driver uses Python 3 and the operating system’s advisory lock on the private run directory. An interrupted process releases that lock automatically. Every deployment step writes its signed transaction before submission. A resume rechecks receipts, creation addresses, calldata, and remaining gas budget.

For a separately authorized live deployment, the release owner supplies the deployment signer through `SEAL_DEPLOYER_PRIVATE_KEY`, uses `--broadcast` in place of `--fork`, and passes the reviewed `--plan-sha256`. The Safe remains the pool manager. Provide its owners the unsigned `safe-launch.json` from the run directory. A rerun exports only the remaining registrations.

After activation, run `node --experimental-strip-types scripts/deploy/ethereum.ts --finalize --directory <private-run> --site <public-site.json>`. The reviewed site file names the public `rpcUrl` and `relayerUrl`. Finalization checks each launch position, deployment receipt, current runtime pin, manager and zero initial intent fee. It writes `mainnet-config.json`, `relayer-pins.json`, and `deployment-receipts.json`. A fork catalog is marked as a fork. Review the three public records before promoting them. Keep the private deployment journal in its original directory for receipt reconciliation.
