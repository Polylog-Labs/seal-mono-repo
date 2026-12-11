/** The Ethereum deployment journal is private. Only the completed public files belong in config/ethereum. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  Contract,
  Transaction,
  Wallet,
  getAddress,
  getCreateAddress,
  keccak256,
  parseEther,
  parseUnits,
  type TransactionRequest,
} from "ethers";
import profile from "../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import {
  connect,
  dependencyProblems,
  detectTarget,
  isLoopback,
} from "../lib/deploy-chain.ts";
import { DeploymentJournal } from "../lib/deploy-journal.ts";
import { ethereumListingBatch } from "../lib/ethereum-listings.ts";
import {
  deploySealPool,
  sealListings,
  sealPositions,
  verifyEthereumPoolManager,
} from "../lib/seal-deployment.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({
  options: {
    directory: { type: "string" },
    fork: { type: "boolean" },
    broadcast: { type: "boolean" },
    finalize: { type: "boolean" },
    budget: { type: "string" },
    "max-gwei": { type: "string" },
    "plan-sha256": { type: "string" },
    site: { type: "string" },
  },
});
assert.ok(
  !(values.broadcast && values.fork),
  "Select live broadcast or a local rehearsal",
);
const endpoint = process.env.ETHEREUM_MAINNET_RPC || profile.publicRpc;
const rpc = connect(endpoint);
const directory = resolve(
  values.directory ?? resolve(root, ".local/ethereum-deployment"),
);
const json = async (name: string) =>
  JSON.parse(await readFile(join(directory, name), "utf8"));
async function output(name: string, value: unknown) {
  const tmp = join(directory, name + "." + process.pid + ".tmp");
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, join(directory, name));
}
const artifactRoot = join(root, "seal-pool/packages/contracts/out");
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const commit = git("rev-parse", "HEAD");
const plan = createHash("sha256")
  .update(commit)
  .update(JSON.stringify(profile));
const files = (await readdir(artifactRoot, { recursive: true }))
  .filter((path) => path.endsWith(".json") && !path.startsWith("build-info/"))
  .sort();
assert.ok(files.length, "Run just build-contracts");
for (const file of files) {
  const artifact = JSON.parse(await readFile(join(artifactRoot, file), "utf8"));
  if (artifact.bytecode?.object)
    plan.update(JSON.stringify([file, artifact.bytecode.object]));
}
const fingerprint = plan.digest("hex");
let lock = false;
try {
  const target = await detectTarget(rpc, endpoint);
  assert.equal(
    target.chainId,
    1,
    "Use Ethereum or a chain-ID-1 Anvil fork of Ethereum",
  );
  if (values.fork)
    assert.equal(target.kind, "fork", "Fork rehearsal requires loopback Anvil");
  if (values.broadcast) {
    assert.equal(
      target.kind,
      "live",
      "Broadcast is for the live Ethereum endpoint",
    );
    git("diff", "--quiet", "HEAD", "--", ".");
    assert.equal(
      values["plan-sha256"],
      fingerprint,
      "Approve the preflight source and build digest",
    );
  }
  const head = await rpc.getBlockNumber();
  const manager = getAddress(profile.authorities.poolManager);
  const dependencies = Object.entries(
    profile.deployment.codeHashes.contracts,
  ).map(([address, pin]) => ({ address, ...pin }));
  const problems = await dependencyProblems(rpc, dependencies, head);
  assert.deepEqual(
    problems,
    [],
    "Ethereum dependency mismatch: " + problems.join(", "),
  );
  await verifyEthereumPoolManager(rpc, manager, head);
  const weth = profile.assets.find((asset) => asset.symbol === "WETH")!.address;
  const positions = sealPositions(
    sealListings(
      profile.assets.map((asset) => ({
        ...asset,
        modes: asset.modes.map((mode) => {
          assert.ok(mode === "idle" || mode === "aave");
          return mode;
        }),
      })),
      weth,
    ),
  );
  const identity =
    target.kind === "fork" ? "fork-" + target.forkBlockHash : "ethereum";
  const preflight = {
    commit,
    planSha256: fingerprint,
    target: identity,
    chainId: 1,
    poolManager: manager,
    dependencyCount: dependencies.length,
    positions: positions.length,
  };
  console.log(JSON.stringify(preflight));
  if (values.finalize || values.fork || values.broadcast) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await mkdir(join(directory, "broadcast.lock"), { mode: 0o700 });
    lock = true;
  }
  if (values.finalize) {
    assert.ok(
      !values.broadcast && !values.fork && values.site,
      "Finalize is read-only and requires a reviewed public --site file",
    );
    const candidate = await json("deployment-candidate.json");
    assert.equal(candidate.release.target, identity);
    assert.equal(candidate.release.planSha256, fingerprint);
    const pool = new Contract(
      candidate.config.pool,
      [
        "function registered(bytes32) view returns(bool)",
        "function POOL_MANAGER() view returns(address)",
      ],
      rpc,
    );
    assert.equal(await pool.POOL_MANAGER({ blockTag: head }), manager);
    for (const { id } of positions)
      assert.ok(
        await pool.registered(id, { blockTag: head }),
        "Safe activation incomplete for " + id,
      );
    for (const [address, hash] of Object.entries(candidate.config.codeHashes))
      assert.equal(
        keccak256(await rpc.getCode(address, head)),
        hash,
        "Deployment runtime changed at " + address,
      );
    const checkpoint = await rpc.getBlock(candidate.config.deploymentBlock);
    assert.ok(checkpoint?.hash);
    for (const tx of candidate.receipts.transactions) {
      const receipt = await rpc.getTransactionReceipt(tx.hash);
      assert.ok(
        receipt?.status === 1 && receipt.blockHash === tx.blockHash,
        "Receipt changed for " + tx.step,
      );
    }
    const site = JSON.parse(await readFile(values.site, "utf8"));
    const walletRpc = target.kind === "fork" ? endpoint : site.rpcUrl;
    for (const url of [walletRpc, site.relayerUrl]) {
      const parsed = new URL(url);
      assert.ok(
        (target.kind === "fork"
          ? isLoopback(url) && ["http:", "https:"].includes(parsed.protocol)
          : parsed.protocol === "https:") &&
          !parsed.search &&
          !parsed.username &&
          !parsed.password,
        "Use reviewed public endpoints",
      );
    }
    const config = { ...candidate.config, positions };
    const pins = {
      version: 1,
      chainId: 1,
      pool: config.pool,
      codeHashes: {
        ...config.codeHashes,
        ...Object.fromEntries(
          dependencies.map((pin) => [getAddress(pin.address), pin.codeHash]),
        ),
      },
    };
    const feeBps = Number(
      await new Contract(
        config.intentAdapter,
        ["function feeBps() view returns(uint16)"],
        rpc,
      ).feeBps({ blockTag: head }),
    );
    assert.equal(feeBps, 0, "Review any changed launch intent fee");
    const wallet = {
      version: 1,
      local: target.kind === "fork",
      ...(target.kind === "fork"
        ? {
            fork: {
              chainId: 1,
              blockNumber: target.forkBlock,
              blockHash: target.forkBlockHash,
            },
          }
        : {}),
      chainId: 1,
      chainName: "Ethereum",
      deploymentId: "ethereum-" + config.pool.toLowerCase(),
      rpcUrl: walletRpc,
      relayerUrl: site.relayerUrl,
      relayerTransport: "private-queue",
      relayerDiscoverKey: true,
      rpcPolicy: {
        checkpoint: { number: checkpoint.number, hash: checkpoint.hash },
        maxHeadAgeSeconds: 300,
        maxHeadLagBlocks: 8,
        requestTimeoutMs: 8000,
      },
      pool: config.pool,
      aavePool: profile.aavePool,
      recoveryMode: "local",
      recoveryIndex: "public",
      sealPool: config,
      codeHashes: config.codeHashes,
    };
    await output("deployment-receipts.json", {
      ...candidate.receipts,
      release: {
        ...preflight,
        launchPositions: positions,
        intentFillFeeBps: feeBps,
      },
    });
    await output("relayer-pins.json", pins);
    await output("mainnet-config.json", wallet);
  } else if (values.fork || values.broadcast) {
    assert.ok(
      values.budget && values["max-gwei"],
      "Set the total ETH gas budget and the per-gas fee ceiling",
    );
    const budget = parseEther(values.budget);
    const ceiling = parseUnits(values["max-gwei"], "gwei");
    assert.ok(budget > 0n && ceiling > 0n);
    const signer = values.fork
      ? await rpc.getSigner(0)
      : new Wallet(process.env.SEAL_DEPLOYER_PRIVATE_KEY ?? "", rpc);
    const deployer = await signer.getAddress();
    assert.notEqual(deployer, manager);
    const journal = await DeploymentJournal.open(directory, rpc, {
      chainId: 1,
      deployer,
      plan: fingerprint,
      commit,
      target: identity,
    });
    await journal.recheck();
    function committedCost() {
      return journal.record.steps.reduce((sum, step) => {
        assert.ok(step.raw, "Deployment step is missing its signed bytes");
        const old = Transaction.from(step.raw);
        return sum + old.gasLimit * old.maxFeePerGas!;
      }, 0n);
    }
    assert.ok(
      committedCost() <= budget,
      "Existing reservations exceed this budget",
    );
    async function submit(
      name: string,
      kind: "deploy" | "call",
      tx: TransactionRequest,
    ) {
      const old = journal.find(name);
      if (old) {
        assert.ok(old.raw);
        const previous = Transaction.from(old.raw);
        assert.equal(previous.data, tx.data);
        assert.equal(previous.to, tx.to ?? null);
      }
      const receipt = await journal.submit(
        name,
        kind,
        name,
        {
          async sign() {
            const estimate = await rpc.estimateGas({ ...tx, from: deployer });
            const gasLimit = (estimate * 120n) / 100n;
            assert.ok(
              gasLimit <= BigInt(profile.deployment.txGasCap),
              "Step exceeds the profile gas cap: " + name,
            );
            assert.ok(
              committedCost() + gasLimit * ceiling <= budget,
              "Step exceeds the cumulative gas budget: " + name,
            );
            const fees = await rpc.getFeeData();
            assert.ok(
              fees.maxFeePerGas &&
                fees.maxFeePerGas <= ceiling &&
                fees.maxPriorityFeePerGas != null,
              "Current gas exceeds the fee ceiling",
            );
            const nonce = await rpc.getTransactionCount(deployer, "pending");
            const raw = await signer.signTransaction({
              ...tx,
              nonce,
              chainId: 1,
              type: 2,
              gasLimit,
              maxFeePerGas: fees.maxFeePerGas,
              maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
            });
            return { raw, hash: keccak256(raw), nonce };
          },
          async broadcast(raw) {
            await rpc.broadcastTransaction(raw);
          },
        },
        target.kind === "fork" ? 1 : profile.deployment.confirmations,
      );
      if (kind === "deploy")
        assert.equal(
          receipt.contractAddress,
          getCreateAddress({
            from: deployer,
            nonce: journal.find(name)!.nonce!,
          }),
        );
      return receipt;
    }
    const deployed = await deploySealPool(
      rpc,
      signer,
      root,
      { poolManager: manager, aavePool: profile.aavePool, weth },
      submit,
    );
    const receipts = {
      chainId: 1,
      deployer,
      pool: deployed.config.pool,
      contracts: deployed.journal,
      transactions: journal.record.steps.map(
        ({ step, address, block, blockHash, hash, gasUsed }) => ({
          step,
          address,
          block,
          blockHash,
          hash,
          gasUsed,
        }),
      ),
    };
    await output("deployment-candidate.json", {
      config: deployed.config,
      receipts,
      release: preflight,
    });
    const remaining = await ethereumListingBatch(rpc, deployed.config, true);
    await output("safe-launch.json", remaining);
    await journal.complete();
    console.log(
      "Deployment recorded in " +
        relative(root, directory) +
        ". Finalize after the Safe registers all positions.",
    );
  }
} finally {
  if (lock) await rmdir(join(directory, "broadcast.lock"));
  rpc.destroy();
}
