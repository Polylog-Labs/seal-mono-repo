import type { MarginDeployment } from "../../apps/shared/margin-markets.ts";
import { readFile, writeFile } from "node:fs/promises";
import { parseXWingPublicKey } from "@seal-pool/sdk";
import * as utils from "ethers";
import {
  baseRelayOracles,
  ethereumRelayOracles,
} from "../lib/ethereum-relay-oracles.ts";
import { sealPositionId, type SealPosition } from "../lib/seal-deployment.ts";
import { pathToFileURL } from "node:url";

/** Gas budget of one relayed transact: about 4.5M measured on a mainnet fork. */
const TRANSACT_GAS = 6_000_000;
/** A relayed consolidation: its payment and the consolidation, about 4.6M more. */
const CONSOLIDATE_GAS = 12_000_000;
/** Reserve 25% over a five-million gas simulation for a two-note ETH conversion. */
const CONVERT_GAS = 6_250_000;
/** Sepolia prices state creation higher than the pinned fork: its floors (`SEPOLIA_ACTION_GAS`). */
const SEPOLIA_GAS = {
  transfer: 9_000_000,
  withdraw: 9_000_000,
  consolidate: 18_500_000,
};

type RelayerDeployment = {
  chainId: number;
  codeHashes?: Record<string, string>;
  sealPool: {
    chainId: number;
    pool: string;
    weth: string;
    positions: readonly SealPosition[];
    deploymentBlock?: number;
    codeHashes?: Record<string, string>;
    intentAdapter?: string;
    depositAdapter?: string;
    marginAdapters?: MarginDeployment[];
    depositAddressFactory?: string;
    rfqAdapter?: string;
    convertAdapter?: string;
    batchSettlement?: string;
  };
};

type FeeAsset = {
  underlying: string;
  symbol: string;
  decimals: number;
  nativeWrapped: boolean;
  usd: ReturnType<typeof ethereumRelayOracles>["nativeUsd"];
  testFee: string | null;
};

/**
 * The relayer's public configuration for a deployment of the hash-based pool: the deployment's
 * `sealPool` section (as `deployLocalSealPool` writes it) and the executor's public keys. Private
 * worker and API secrets stay in separate files. Market routes use the adapters of this pool.
 */
export function relayerConfig(
  deployment: RelayerDeployment,
  keys: { executor: string; submissionKey: string },
) {
  const seal = deployment.sealPool;
  if (
    ![1, 8453, 11155111, 31337, 31338, 31339].includes(deployment.chainId) ||
    seal?.chainId !== deployment.chainId ||
    !utils.isAddress(seal.pool) ||
    BigInt(seal.pool) === 0n ||
    !utils.isAddress(seal.weth) ||
    BigInt(seal.weth) === 0n ||
    !utils.isAddress(keys.executor) ||
    BigInt(keys.executor) === 0n ||
    keys.executor.toLowerCase() === seal.pool.toLowerCase() ||
    !Array.isArray(seal.positions) ||
    seal.positions.length === 0 ||
    seal.positions.length > 128
  )
    throw new Error("Invalid intent service deployment identity");
  const active = seal.marginAdapters?.filter((entry) => entry.open) ?? [];
  if (active.length > 1) throw new Error("Multiple active margin deployments");
  const margin = active[0];
  const contracts = new Set([
    seal.pool.toLowerCase(),
    keys.executor.toLowerCase(),
  ]);
  for (const adapter of [
    seal.intentAdapter,
    seal.depositAdapter,
    margin?.sponsor,
    margin?.walletAdapter,
    margin?.poolAdapter,
    margin?.fees,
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
  const base = deployment.chainId === 8453 ? baseRelayOracles() : undefined;
  const oracles = deployment.chainId === 1 ? ethereumRelayOracles() : base;
  const local = [31337, 31338, 31339].includes(deployment.chainId);
  if (oracles && !oracles.assets[seal.weth.toLowerCase()]?.nativeWrapped)
    throw new Error(
      `${base ? "Base" : "Ethereum"} WETH differs from relay fee policy`,
    );
  const ids = new Set<string>();
  const tokens = new Map<string, SealPosition>();
  const positions: SealPosition[] = seal.positions.map(
    (position: SealPosition) => {
      if (
        !utils.isAddress(position?.token) ||
        typeof position.id !== "string" ||
        !["idle", "aave"].includes(position.mode) ||
        ids.has(position.id.toLowerCase()) ||
        position.id.toLowerCase() !==
          sealPositionId(position.token, position.mode).toLowerCase() ||
        !Number.isInteger(position.decimals) ||
        position.decimals < 0 ||
        position.decimals > 36 ||
        typeof position.symbol !== "string" ||
        position.symbol.length === 0 ||
        Buffer.byteLength(position.symbol) > 16
      )
        throw new Error("Invalid position deployment");
      ids.add(position.id.toLowerCase());
      // Both modes share a single entry in the relayer's fee table.
      const token = position.token.toLowerCase();
      const existing = tokens.get(token);
      if (
        existing &&
        (existing.decimals !== position.decimals ||
          existing.symbol !== position.symbol)
      )
        throw new Error("Conflicting token metadata across positions");
      tokens.set(token, position);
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
  const assets: Record<string, FeeAsset> = {};
  for (const [key, position] of tokens) {
    const native = BigInt(position.token) === 0n;
    const underlying = native ? seal.weth : position.token;
    const policy = oracles?.assets[underlying.toLowerCase()];
    if (oracles && !policy) continue;
    const nativeWrapped =
      native || underlying.toLowerCase() === seal.weth.toLowerCase();
    if (
      position.decimals > 18 ||
      (nativeWrapped && position.decimals !== 18) ||
      (policy && position.decimals !== policy.decimals)
    )
      throw new Error("Invalid fee asset decimals");
    assets[key] = {
      underlying,
      // ETH is priced as the WETH it leaves the pool as.
      symbol: policy?.symbol ?? (native ? "WETH" : position.symbol),
      decimals: position.decimals,
      // ETH and WETH are valued as the native coin.
      nativeWrapped,
      usd: policy?.usd ?? [],
      testFee: local
        ? (10n ** BigInt(position.decimals) / 100n || 1n).toString()
        : null,
    };
  }
  const codeHashes = { ...deployment.codeHashes };
  if (margin) {
    for (const address of [
      margin.sponsor,
      margin.walletAdapter,
      margin.poolAdapter,
      margin.fees,
    ]) {
      if (
        !utils.isAddress(address) ||
        !utils.isHexString(margin.codeHashes[address], 32)
      )
        throw new Error("Missing margin contract pin");
    }
    for (const [address, hash] of Object.entries(margin.codeHashes)) {
      if (
        !utils.isAddress(address) ||
        !utils.isHexString(hash, 32) ||
        Object.keys(codeHashes).some(
          (key) => key.toLowerCase() === address.toLowerCase(),
        )
      )
        throw new Error("Invalid margin contract pin");
      codeHashes[address] = hash;
    }
  }
  const convertAdapter = seal.convertAdapter;
  const convertPin =
    convertAdapter &&
    Object.entries(seal.codeHashes ?? {}).find(
      ([address]) => address.toLowerCase() === convertAdapter.toLowerCase(),
    )?.[1];
  if (convertAdapter && convertPin) codeHashes[convertAdapter] = convertPin;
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
    ...(margin && { marginSponsor: margin.sponsor }),
    ...(seal.depositAddressFactory && {
      depositAddressFactory: seal.depositAddressFactory,
    }),
    ...(seal.rfqAdapter && { rfq: { adapter: seal.rfqAdapter } }),
    // The batch route runs where the deployment names its BatchSettlement.
    ...(seal.batchSettlement ? { batchSettlement: seal.batchSettlement } : {}),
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
    nativeUsd: oracles?.nativeUsd ?? [],
    gasPriceOracle: base?.gasPriceOracle ?? null,
    sequencerUptimeFeed: base?.sequencerUptimeFeed ?? null,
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
        `Self-paid only: ${position.symbol} ${position.id} has no fee policy for this network.`,
      );
  await writeFile(outputPath, JSON.stringify(config, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    "Simulation-only configuration created. Verify asset valuations and budgets before enabling signing.",
  );
}
