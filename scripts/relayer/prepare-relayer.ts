import { readFile, writeFile } from "node:fs/promises";
import { parseXWingPublicKey } from "@seal-pool/sdk";
import * as utils from "ethers";
import { ethereumRelayOracles } from "../lib/ethereum-relay-oracles.ts";
import { sealPositionId } from "../lib/seal-deployment.ts";
import { pathToFileURL } from "node:url";

/** Gas budget of one relayed transact: about 4.5M measured on a mainnet fork. */
const TRANSACT_GAS = 6_000_000;
/** A relayed consolidation: its payment and the consolidation, about 4.6M more. */
const CONSOLIDATE_GAS = 12_000_000;
/** A transact plus redemption and redeposit through ConvertAdapter. */
const CONVERT_GAS = 6_000_000;
/** Sepolia prices state creation higher than the pinned fork: its floors (`SEPOLIA_ACTION_GAS`). */
const SEPOLIA_GAS = {
  transfer: 9_000_000,
  withdraw: 9_000_000,
  consolidate: 18_500_000,
};

type SealPositionRecord = {
  id: string;
  token: string;
  symbol: string;
  decimals: number;
  mode: "idle" | "aave";
};

/**
 * The relayer's public configuration for a deployment of the hash-based pool: the deployment's
 * `sealPool` section (as `deployLocalSealPool` writes it) and the executor's public keys. Private
 * worker and API secrets stay in separate files. Market routes use the adapters of this pool.
 */
export function relayerConfig(deployment, keys) {
  const seal = deployment.sealPool;
  if (
    ![1, 8453, 11155111, 31337, 31338, 31339].includes(deployment.chainId) ||
    seal?.chainId !== deployment.chainId ||
    !utils.isAddress(seal.pool) ||
    BigInt(seal.pool) === 0n ||
    !utils.isAddress(seal.weth) ||
    !utils.isAddress(keys.executor) ||
    BigInt(keys.executor) === 0n ||
    !Array.isArray(seal.positions) ||
    seal.positions.length === 0
  )
    throw new Error("Invalid intent service deployment identity");
  const contracts = new Set([
    seal.pool.toLowerCase(),
    keys.executor.toLowerCase(),
  ]);
  for (const adapter of [
    seal.intentAdapter,
    seal.depositAdapter,
    seal.depositAddressFactory,
    seal.rfqAdapter,
    seal.convertAdapter,
    seal.batchSettlement,
  ]) {
    if (adapter === undefined) continue;
    if (
      !utils.isAddress(adapter) ||
      BigInt(adapter) === 0n ||
      contracts.has(adapter.toLowerCase())
    )
      throw new Error("Invalid SealPool market adapter");
    contracts.add(adapter.toLowerCase());
  }
  parseXWingPublicKey(keys.submissionKey, "0x");
  const sepolia = deployment.chainId === 11155111;
  const ethereum =
    deployment.chainId === 1 ? ethereumRelayOracles() : undefined;
  const local = [31337, 31338, 31339].includes(deployment.chainId);
  const positions: SealPositionRecord[] = seal.positions.map(
    (position: SealPositionRecord) => {
      if (
        !utils.isAddress(position.token) ||
        !["idle", "aave"].includes(position.mode) ||
        position.id?.toLowerCase() !==
          sealPositionId(position.token, position.mode).toLowerCase() ||
        !Number.isInteger(position.decimals) ||
        position.decimals < 0 ||
        position.decimals > 36 ||
        typeof position.symbol !== "string" ||
        position.symbol.length === 0
      )
        throw new Error("Invalid position deployment");
      return {
        id: position.id,
        token: position.token,
        mode: position.mode,
        symbol: position.symbol,
        decimals: position.decimals,
      };
    },
  );
  // One asset per token the positions hold, keyed by the token. ETH, the zero token, leaves the
  // pool as WETH.
  const assets: Record<string, any> = {};
  for (const position of positions) {
    const key = position.token.toLowerCase();
    if (key in assets) continue;
    const native = BigInt(position.token) === 0n;
    const underlying = native ? seal.weth : position.token;
    const policy = ethereum?.assets[underlying.toLowerCase()];
    if (ethereum && !policy) continue;
    if (policy && position.decimals !== policy.decimals)
      throw new Error("Fee asset decimals differ from Ethereum policy");
    assets[key] = {
      underlying,
      // ETH is priced as the WETH it leaves the pool as.
      symbol: policy?.symbol ?? (native ? "WETH" : position.symbol),
      decimals: position.decimals,
      // ETH and WETH are valued as the native coin.
      nativeWrapped:
        native || underlying.toLowerCase() === seal.weth.toLowerCase(),
      usd: policy?.usd ?? [],
      testFee: local
        ? (10n ** BigInt(position.decimals) / 100n || 1n).toString()
        : null,
    };
  }
  const codeHashes = { ...deployment.codeHashes };
  const convertAdapter = seal.convertAdapter;
  const convertPin =
    convertAdapter &&
    Object.entries(seal.codeHashes ?? {}).find(
      ([address]) => address.toLowerCase() === convertAdapter.toLowerCase(),
    )?.[1];
  if (convertPin) codeHashes[convertAdapter] = convertPin;
  const convertEnabled =
    convertAdapter &&
    Object.keys(codeHashes).some(
      (address) => address.toLowerCase() === convertAdapter.toLowerCase(),
    );
  const gas = {
    ...(sepolia
      ? SEPOLIA_GAS
      : {
          transfer: TRANSACT_GAS,
          withdraw: TRANSACT_GAS,
          consolidate: CONSOLIDATE_GAS,
        }),
    ...(convertEnabled ? { convert: sepolia ? 10_000_000 : CONVERT_GAS } : {}),
  };
  return {
    chainId: deployment.chainId,
    pool: seal.pool,
    ...(convertEnabled ? { convertAdapter } : {}),
    ...(seal.intentAdapter && { intentAdapter: seal.intentAdapter }),
    ...(seal.depositAdapter && { depositAdapter: seal.depositAdapter }),
    ...(seal.depositAddressFactory && {
      depositAddressFactory: seal.depositAddressFactory,
    }),
    ...(seal.rfqAdapter && { rfq: { adapter: seal.rfqAdapter } }),
    // The batch route runs where the deployment names its BatchSettlement; Sepolia has none.
    ...(seal.batchSettlement && !sepolia
      ? { batchSettlement: seal.batchSettlement }
      : {}),
    ...(seal.deploymentBlock ? { deploymentBlock: seal.deploymentBlock } : {}),
    executor: keys.executor,
    submissionKey: keys.submissionKey,
    positions,
    mode: "simulate",
    // Populate from independently checked deployment artifacts before admission.
    // `seal-intent-service pin-code` prints candidate RPC observations for comparison.
    codeHashes,
    trustedProxies: [],
    pauseSigning: false,
    assets,
    nativeUsd: ethereum?.nativeUsd ?? [],
    gasPriceOracle:
      deployment.chainId === 8453
        ? "0x420000000000000000000000000000000000000F"
        : null,
    // Set the chain's verified feed before enabling Base, including simulations.
    sequencerUptimeFeed: null,
    // The consolidation that claims fee notes is a proof like a transfer's.
    overrides: { feeClaimGas: gas.transfer },
    actionGas: gas,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [deploymentPath, publicKeysPath, outputPath] = process.argv.slice(2);
  if (!deploymentPath || !publicKeysPath || !outputPath)
    throw new Error(
      "Usage: node --experimental-strip-types scripts/relayer/prepare-relayer.ts DEPLOYMENT_JSON PUBLIC_KEYS_JSON NEW_CONFIG_JSON",
    );
  const deployment = JSON.parse(await readFile(deploymentPath, "utf8"));
  const config = relayerConfig(
    deployment,
    JSON.parse(await readFile(publicKeysPath, "utf8")),
  );
  for (const position of config.positions)
    if (!(position.token.toLowerCase() in config.assets))
      console.log(
        `Self-paid only: ${position.symbol} ${position.id} has no Ethereum fee policy.`,
      );
  await writeFile(outputPath, JSON.stringify(config, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    "Simulation-only configuration created. Verify asset valuations and budgets before enabling signing.",
  );
}
