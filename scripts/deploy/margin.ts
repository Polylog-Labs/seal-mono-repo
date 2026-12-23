/** Independently deploy or replace the optional extension against an existing
 * finalized pool. This driver never edits the original deployment directory. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import {
  Contract,
  getAddress,
  keccak256,
  type JsonRpcProvider,
  type Signer,
} from "ethers";
import {
  INITIAL_MARGIN_FEE_BPS,
  type MarginDeployment,
} from "../../apps/shared/margin-markets.ts";
import { anchor } from "../release/ethereum-candidate.ts";
import { checkInitcode } from "../release/ethereum-creations.ts";
import { verifyCreation } from "../lib/production-runtime.ts";
import { sha256Hex } from "../lib/deploy-plan.ts";
import { lockDeploymentRun, writeAtomic } from "../lib/deploy-journal.ts";
import {
  marginPins,
  marginPlan,
  marginPlanDigest,
  readMarginArtifacts,
  verifyMarginDependencies,
} from "../lib/margin-deployment.ts";
import { deployPinnedCreations } from "../lib/production-deployment.ts";
import {
  verifyProductionNetwork,
  type ProductionProfile,
} from "../lib/production-profile.ts";

export async function prepareMarginRelease(
  root: string,
  network: ProductionProfile,
  file: string,
  commit: string,
) {
  const bytes = await readFile(file);
  const wallet = JSON.parse(bytes.toString());
  const pool = getAddress(wallet.pool);
  assert.equal(wallet.chainId, network.chainId, "Wrong wallet chain");
  assert.equal(wallet.sealPool.chainId, network.chainId);
  assert.equal(getAddress(wallet.sealPool.pool), pool);
  assert.equal(getAddress(wallet.sealPool.poolManager), network.poolManager);
  assert.equal(getAddress(wallet.sealPool.weth), network.weth);
  assert.equal(getAddress(wallet.sealPool.aavePool), network.aavePool);
  assert.equal(wallet.preview ?? false, false);
  const poolHash = wallet.sealPool.codeHashes[pool];
  assert.match(poolHash, /^0x[0-9a-f]{64}$/);
  assert.equal(poolHash, wallet.codeHashes[pool]);
  const artifacts = await readMarginArtifacts(root);
  const digest = sha256Hex(
    marginPlanDigest(network, pool, commit) + sha256Hex(bytes),
  );
  return { wallet, pool, poolHash, artifacts, digest, input: resolve(file) };
}

export async function runMarginRelease(
  network: ProductionProfile,
  rpc: JsonRpcProvider,
  plan: Awaited<ReturnType<typeof prepareMarginRelease>>,
  options: {
    directory: string;
    commit: string;
    live: boolean;
    identity: string;
    mode: "preflight" | "deploy" | "verify" | "finalize";
    signer: () => Promise<Signer>;
    budget: bigint;
    limit: bigint;
    checking: (stage: string) => void;
  },
) {
  const { directory, commit, live, identity, mode, checking } = options;
  const { wallet, pool, poolHash, artifacts, digest } = plan;
  const { chainId } = network;
  assert.equal(
    wallet.local,
    !live,
    "Expected the matching live or fork wallet",
  );
  if (!live) assert.equal(identity, "fork-" + wallet.fork.blockHash);
  const verifying = mode === "verify" || mode === "finalize";
  const selected = await anchor(
    rpc,
    verifying && live ? "finalized" : "latest",
  );
  checking("checking the existing pool and margin dependencies");
  await verifyProductionNetwork(rpc, network, selected.number);
  await verifyMarginDependencies(rpc, network, pool, poolHash, selected.number);
  assert.deepEqual(await anchor(rpc, selected.number), selected);
  const preflight = {
    commit,
    planSha256: digest,
    chainId,
    target: identity,
    pool,
    poolManager: network.poolManager,
    initialFeeBps: INITIAL_MARGIN_FEE_BPS,
    ...(live ? { deployer: network.deployer } : {}),
    creations: Object.keys(marginPins),
  };
  if (mode === "preflight") {
    console.log(JSON.stringify(preflight));
    return;
  }
  assert.notEqual(
    directory,
    dirname(plan.input),
    "Use a separate margin run directory",
  );
  const lock = await lockDeploymentRun(directory);
  try {
    const file = join(directory, "margin-receipts.json");
    if (mode === "deploy") {
      const { journal, deployer, deployed } = await deployPinnedCreations(
        rpc,
        await options.signer(),
        network,
        options,
        {
          pins: marginPins,
          digest,
          prepare: async (from, nonce) =>
            marginPlan(artifacts, network, pool, from, nonce),
        },
      );
      await writeAtomic(file, {
        release: preflight,
        deployer,
        config: deployed.config,
        transactions: journal.record.steps.map(
          ({ step, nonce, hash, block, blockHash, address, gasUsed }) => ({
            step,
            nonce,
            hash,
            block,
            blockHash,
            address,
            gasUsed,
          }),
        ),
      });
      await journal.complete();
      console.log(JSON.stringify({ ...preflight, margin: deployed.config }));
      return;
    }
    checking("verifying margin creation receipts and runtimes");
    const receipts = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(receipts.release, preflight);
    const deployer = getAddress(receipts.deployer);
    if (live) assert.equal(deployer, network.deployer);
    const steps = receipts.transactions;
    assert.equal(steps.length, Object.keys(marginPins).length);
    const expected = marginPlan(
      artifacts,
      network,
      pool,
      deployer,
      steps[0].nonce,
    );
    for (const [index, role] of (
      Object.keys(marginPins) as (keyof typeof marginPins)[]
    ).entries()) {
      const step = steps[index];
      const [tx, receipt] = await Promise.all([
        rpc.getTransaction(step.hash),
        rpc.getTransactionReceipt(step.hash),
      ]);
      assert.ok(
        tx &&
          receipt &&
          step.step === role &&
          tx.value === 0n &&
          tx.nonce === steps[0].nonce + index &&
          tx.chainId === BigInt(chainId),
      );
      assert.ok(
        receipt.blockHash === step.blockHash &&
          receipt.blockNumber === step.block &&
          step.block <= selected.number,
      );
      assert.equal(step.address, expected.at(role));
      checkInitcode(tx.data, marginPins[role], expected.args[role]);
      await verifyCreation(rpc, expected, role, receipt, step.hash, deployer);
    }
    const generation: MarginDeployment = {
      fromBlock: steps[0].block,
      creationTxs: steps.map((s: { hash: string }) => s.hash),
      open: true,
      codeHashes: Object.fromEntries(expected.runtimes),
      walletAdapter: expected.at("SealPublicMarginAdapter"),
      poolAdapter: expected.at("SealPoolMarginAdapter"),
      fees: expected.at("MarginFees"),
      sponsor: expected.at("SealMarginSponsor"),
    };
    assert.deepEqual(receipts.config, generation);
    const fees = new Contract(generation.fees, artifacts.MarginFees.abi, rpc);
    const at = { blockTag: generation.fromBlock };
    assert.equal(await fees.POOL_MANAGER(at), network.poolManager);
    assert.equal(await fees.privateFeeBps(at), BigInt(INITIAL_MARGIN_FEE_BPS));
    assert.equal(await fees.publicFeeBps(at), BigInt(INITIAL_MARGIN_FEE_BPS));
    const previous: MarginDeployment[] = wallet.sealPool.marginAdapters ?? [];
    const adapters = [
      generation,
      ...previous.map((entry) => ({ ...entry, open: false })),
    ];
    const addresses = new Set<string>();
    for (const entry of adapters) {
      for (const [address, hash] of Object.entries(entry.codeHashes)) {
        assert.ok(
          !addresses.has(getAddress(address)),
          "Duplicate margin deployment",
        );
        addresses.add(getAddress(address));
        assert.equal(
          keccak256(await rpc.getCode(address, selected.number)),
          hash,
        );
      }
    }
    assert.deepEqual(await anchor(rpc, selected.number), selected);
    if (mode === "finalize") {
      await writeAtomic(join(directory, "mainnet-config.json"), {
        ...wallet,
        sealPool: { ...wallet.sealPool, marginAdapters: adapters },
      });
    }
    console.log(
      JSON.stringify({
        chainId,
        pool,
        verifiedBlock: selected.number,
        margin: adapters,
      }),
    );
  } finally {
    await lock.close();
  }
}
