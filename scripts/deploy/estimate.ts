/** Read-only fee estimates for a full run of the reviewed deployment. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type {
  NetworkName,
  ProductionProfile,
} from "../lib/production-profile.ts";
import { mainnetCommit } from "./make-tools.ts";
import samples from "./rehearsal-gas.json" with { type: "json" };

// The outer checkout need not have node_modules. Use the same release code
// and locked ethers install as the driver that just passed preflight.
function releaseTools(checkout: string) {
  const load = createRequire(join(checkout, "scripts/deploy/production.ts"));
  return {
    ethers: load("ethers") as typeof import("ethers"),
    chain: load(
      "../lib/deploy-chain.ts",
    ) as typeof import("../lib/deploy-chain.ts"),
    fees: load(
      "../lib/production-fees.ts",
    ) as typeof import("../lib/production-fees.ts"),
    profile: load(
      "../lib/production-profile.ts",
    ) as typeof import("../lib/production-profile.ts"),
    core: load(
      "../lib/ethereum-creations.ts",
    ) as typeof import("../lib/ethereum-creations.ts"),
    runtime: load(
      "../lib/production-runtime.ts",
    ) as typeof import("../lib/production-runtime.ts"),
    margin: load(
      "../lib/margin-deployment.ts",
    ) as typeof import("../lib/margin-deployment.ts"),
  };
}

/** Like waitForGas, cap the suggested tip at 10% of the limit. Never wait in a preflight. */
export function deploymentPrice(
  base: bigint,
  suggested: bigint,
  limit: bigint,
) {
  assert.ok(base >= 0n && suggested >= 0n && limit > 1n);
  const capped = suggested > limit / 10n ? limit / 10n : suggested;
  const tip = capped < 1n ? 1n : capped;
  return { price: base + tip, tip, maximum: limit - 1n };
}

type Creation = { name: string; gas: bigint; limit: bigint };
type BaseFees = {
  data: bigint;
  operator: bigint;
  upper: bigint;
  operatorLimit: bigint;
};

/** Apply the driver's per-transaction reserve to the full plan for comparison. */
export function deploymentCosts(
  rows: Creation[],
  { price, maximum }: ReturnType<typeof deploymentPrice>,
  extras?: BaseFees[],
) {
  if (extras) assert.equal(extras.length, rows.length);
  let execution = 0n,
    reserve = 0n,
    dataFee = 0n,
    operatorFee = 0n;
  for (const { gas, limit } of rows) {
    execution += gas * price;
    reserve += limit * maximum;
  }
  for (const { data, operator, upper, operatorLimit } of extras ?? []) {
    dataFee += data;
    operatorFee += operator;
    reserve += 2n * (upper + operatorLimit);
  }
  return {
    execution,
    dataFee,
    operatorFee,
    spend: execution + dataFee + operatorFee,
    reserve,
  };
}

// Base prices each unsigned transaction individually, including the constructor
// arguments that depend on the sender's starting nonce.
async function baseInputs(
  tools: ReturnType<typeof releaseTools>,
  checkout: string,
  target: ProductionProfile,
  nonce: number,
  wallet?: string,
) {
  if (wallet) {
    const { pool } = JSON.parse(readFileSync(wallet, "utf8"));
    const { args } = tools.margin.marginLayout(
      target,
      pool,
      target.deployer,
      nonce,
    );
    return {
      args,
      artifacts: new Map(
        Object.entries(await tools.margin.readMarginArtifacts(checkout)),
      ),
    };
  }
  const artifacts = await tools.core.readEthereumCreations(checkout);
  const { args } = await tools.runtime.expectedCreations(
    checkout,
    artifacts,
    target,
    target.deployer,
    nonce,
  );
  return { args, artifacts };
}

export async function estimateSpend(
  checkout: string,
  network: NetworkName,
  endpoint?: string,
  wallet?: string,
) {
  assert.equal(samples.commit, mainnetCommit);
  const tools = releaseTools(checkout);
  const { ethers, chain, fees } = tools;
  const { formatEther, formatUnits, parseUnits } = ethers;
  const target = tools.profile.productionProfile(network);
  const { chainId, deployer, gasPriceOracle, maxGwei } = target;
  const measured = wallet ? samples[network].margin : samples[network].core;
  assert.deepEqual(
    Object.keys(measured),
    Object.keys(wallet ? tools.margin.marginPins : target.creationCodeHashes),
  );
  const url = endpoint || target.endpoint;
  const rpc = chain.connect(url, chainId, 12_000);
  try {
    const [id, block, suggestion] = await Promise.all([
      rpc.send("eth_chainId", []),
      rpc.getBlock("latest"),
      rpc.send("eth_maxPriorityFeePerGas", []),
    ]);
    assert.equal(BigInt(id), BigInt(chainId));
    assert.ok(block && block.baseFeePerGas != null);
    if (!chain.isLoopback(url))
      assert.ok(Math.abs(Date.now() / 1000 - block.timestamp) < 120);
    const blockTag = block.number;
    const bid = deploymentPrice(
      block.baseFeePerGas,
      BigInt(suggestion),
      parseUnits(maxGwei, "gwei"),
    );
    const { price, maximum, tip } = bid;
    const balance = await rpc.getBalance(deployer, blockTag);
    const rows = Object.entries(measured).map(([name, units]) => {
      const gas = BigInt(units);
      const limit = fees.deploymentGasLimit(
        gas,
        target.profile.deployment.txGasCap,
        block.gasLimit,
      );
      return { name, gas, limit };
    });
    let extras: BaseFees[] | undefined;
    if (gasPriceOracle) {
      const nonce = await rpc.getTransactionCount(deployer, blockTag);
      const { artifacts, args } = await baseInputs(
        tools,
        checkout,
        target,
        nonce,
        wallet,
      );
      const oracle = new ethers.Contract(
        gasPriceOracle,
        [
          "function getL1Fee(bytes) view returns (uint256)",
          "function getL1FeeUpperBound(uint256) view returns (uint256)",
          "function getOperatorFee(uint256) view returns (uint256)",
        ],
        rpc,
      );
      const values: Record<string, (string | bigint)[]> = args;
      assert.deepEqual(Object.keys(values), Object.keys(measured));
      extras = await chain.mapLimit(
        rows,
        2,
        async ({ name, gas, limit }, index) => {
          const artifact = artifacts.get(name)!;
          const factory = new ethers.ContractFactory(
            artifact.abi,
            artifact.bytecode.object,
          );
          const { data } = await factory.getDeployTransaction(...values[name]);
          const unsigned = ethers.Transaction.from({
            type: 2,
            chainId,
            nonce: nonce + index,
            data,
            gasLimit: limit,
            maxFeePerGas: maximum,
            maxPriorityFeePerGas: tip,
          }).unsignedSerialized;
          const [l1, operator, upper, operatorLimit] = await chain.retry(
            () =>
              Promise.all([
                oracle.getL1Fee(unsigned, { blockTag }),
                oracle.getOperatorFee(gas, { blockTag }),
                oracle.getL1FeeUpperBound(ethers.dataLength(unsigned), {
                  blockTag,
                }),
                oracle.getOperatorFee(limit, { blockTag }),
              ]),
            { attempts: 3 },
          );
          return {
            data: BigInt(l1),
            operator: BigInt(operator),
            upper: BigInt(upper),
            operatorLimit: BigInt(operatorLimit),
          };
        },
      );
    }
    assert.ok(
      block.hash && (await rpc.getBlock(blockTag))?.hash === block.hash,
    );
    const { execution, dataFee, operatorFee, spend, reserve } = deploymentCosts(
      rows,
      bid,
      extras,
    );
    const amount = (wei: bigint) => formatEther(wei) + " ETH";
    const lines = [
      `${network === "base" ? "Base" : "Ethereum"} ${wallet ? "margin" : "core"} estimate for all ${rows.length} creations at block ${blockTag}`,
      `  Estimated spend at ${formatUnits(price, "gwei")} gwei    ${amount(spend)}`,
    ];
    if (gasPriceOracle)
      lines.push(
        `  Execution ${amount(execution)} + L1 data ${amount(dataFee)} + operator ${amount(operatorFee)}`,
      );
    lines.push(
      `  Modeled reserve at the ${maxGwei} gwei cap    ${amount(reserve)}`,
      `  Deployer balance    ${amount(balance)}`,
    );
    if (price > maximum)
      lines.push("  Current fees exceed the cap. Deployment would wait.");
    if (balance < reserve)
      lines.push("  Balance is below the modeled reserve.");
    lines.push(
      "Uses fork gas measurements and current fees. " +
        (wallet
          ? "Excludes core deployment and Safe activation."
          : "Excludes Safe activation and margin."),
    );
    return lines.join("\n");
  } finally {
    rpc.destroy();
  }
}
