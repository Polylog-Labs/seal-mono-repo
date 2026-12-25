/** Shared preflight, journaled CREATE and read-only finalization for Ethereum and Base. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Wallet, getAddress, isError, parseEther, parseUnits } from "ethers";
import {
  connect,
  detectTarget,
  isLoopback,
  isTransient,
  retry,
} from "../lib/deploy-chain.ts";
import { lockDeploymentRun, writeAtomic } from "../lib/deploy-journal.ts";
import { readEthereumCreations } from "../lib/ethereum-creations.ts";
import { listingFile } from "../lib/ethereum-listings.ts";
import { prepareMarginRelease, runMarginRelease } from "./margin.ts";
import {
  assertRunCanStart,
  deployProductionContracts,
} from "../lib/production-deployment.ts";
import {
  productionProfile,
  verifyManagerSafe,
  verifyProductionNetwork,
  type NetworkName,
} from "../lib/production-profile.ts";
import {
  anchor,
  commonBlock,
  inspectCandidate,
  type Candidate,
} from "../release/ethereum-candidate.ts";
import { launchNonce } from "../release/ethereum-activation.ts";
import { expectedCreations } from "../lib/production-runtime.ts";
import type { Receipts } from "../release/ethereum-creations.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

export async function deployProduction(networkName: NetworkName) {
  // RPC errors can include signed transactions, credentials or file contents.
  let stage = "parsing options";
  try {
    await run(networkName, (step) => {
      stage = step;
    });
  } catch (error) {
    let reason = "";
    if (error instanceof assert.AssertionError && !error.generatedMessage)
      reason = ": " + error.message.split("\n")[0].slice(0, 200);
    else if (isTransient(error) || isError(error, "NETWORK_ERROR"))
      reason = ". RPC unavailable. Retry with the same deployment directory.";
    else if (isError(error, "INSUFFICIENT_FUNDS"))
      reason = ". Check the deployment account balance.";
    else if (
      isError(error, "NONCE_EXPIRED") ||
      isError(error, "REPLACEMENT_UNDERPRICED")
    )
      reason =
        ". Check the pending nonce and existing journal before resuming.";
    else if (isError(error, "CALL_EXCEPTION"))
      reason = ". Contract call or gas estimate reverted.";
    else if (
      error instanceof Error &&
      "code" in error &&
      /^[A-Z_]{2,36}$/.test(String(error.code))
    )
      reason = " (" + error.code + ")";
    console.error(networkName + " deployment stopped while " + stage + reason);
    process.exitCode = 1;
  }
}

async function run(networkName: NetworkName, checking: (step: string) => void) {
  const { values } = parseArgs({
    options: {
      directory: { type: "string" },
      margin: { type: "string" },
      fork: { type: "boolean" },
      broadcast: { type: "boolean" },
      verify: { type: "boolean" },
      finalize: { type: "boolean" },
      budget: { type: "string" },
      "max-gwei": { type: "string" },
      "plan-sha256": { type: "string" },
      site: { type: "string" },
      nonce: { type: "string" },
      block: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      [
        "node --experimental-strip-types scripts/deploy/" +
          networkName +
          ".ts" +
          " [--directory PATH]",
        "  Default: verify the release build, network and Safe without sending transactions.",
        "  --margin PATH    Use a finalized wallet for an independent margin deployment",
        "                   Requires a separate --directory. --finalize writes an updated wallet.",
        "  --fork --budget ETH [--max-gwei GWEI]                  Local Anvil only",
        "  --broadcast --plan-sha256 DIGEST --budget ETH [--max-gwei GWEI]",
        "  --verify                                                Before activation",
        "  --finalize --site PATH [--nonce SAFE_NONCE] [--block N] After activation",
      ].join("\n"),
    );
    return;
  }
  assert.ok(
    [values.fork, values.broadcast, values.finalize, values.verify].filter(
      Boolean,
    ).length <= 1,
    "Select one deployment mode",
  );
  assert.ok(
    values.finalize && !values.margin ? values.site : !values.site,
    "Only --finalize takes a required --site file",
  );
  assert.ok(
    values.nonce === undefined || (values.finalize && !values.margin),
    "Use --nonce only with --finalize",
  );
  assert.ok(
    values.block === undefined || (values.finalize && !values.margin),
    "Use --block only with --finalize",
  );
  // Finalize at an earlier finalized block after activation, before a pinned
  // external contract changed, as the candidate check can.
  assert.ok(
    values.block === undefined ||
      (/^[1-9][0-9]*$/.test(values.block) &&
        Number.isSafeInteger(Number(values.block))),
    "Supply --block as a decimal block number",
  );
  if (values.margin !== undefined)
    assert.ok(
      values.margin && values.directory,
      "Use a separate --directory for margin",
    );
  const nonce =
    values.nonce === undefined
      ? undefined
      : launchNonce(true, "safe-launch.json", values.nonce);
  checking("selecting the network and manager");
  const network = productionProfile(networkName);
  const { endpoint, chainId, positions, poolManager, dependencies, profile } =
    network;
  const directory = resolve(
    values.directory ?? join(root, ".local", networkName + "-deployment"),
  );
  const output = (name: string, value: unknown) =>
    writeAtomic(join(directory, name), value);
  checking("checking the build and pinned creation bytecodes");
  const commit = git("rev-parse", "HEAD");
  const margin = values.margin
    ? await prepareMarginRelease(root, network, values.margin, commit)
    : undefined;
  const planSha256 = margin?.digest ?? network.planSha256(commit);
  const creationArtifacts = margin
    ? undefined
    : await readEthereumCreations(root);
  checking("checking the RPC endpoint and chain ID");
  const rpc = connect(endpoint);
  let lock: Awaited<ReturnType<typeof lockDeploymentRun>> | undefined;
  try {
    const target = await detectTarget(rpc, endpoint);
    assert.equal(target.chainId, chainId, "Wrong network for " + networkName);
    const live = target.kind === "live";
    if (values.fork) assert.ok(!live, "Fork rehearsal requires loopback Anvil");
    if (values.broadcast) {
      checking("validating the live network, source and reviewed plan");
      assert.ok(
        live && !isLoopback(endpoint) && !/anvil|hardhat/i.test(target.client),
        "Broadcast requires a live HTTPS endpoint",
      );
      assert.equal(
        git("status", "--porcelain"),
        "",
        "Broadcast requires a clean reviewed checkout",
      );
      assert.equal(
        values["plan-sha256"],
        planSha256,
        "Approve the preflight source and build digest",
      );
    }
    if (!values.verify && !values.finalize) {
      checking("checking that a new run can finish under the chain's rules");
      await assertRunCanStart(
        rpc,
        values.fork || values.broadcast ? directory : undefined,
      );
    }
    const identity =
      target.kind === "fork" ? "fork-" + target.forkBlockHash : networkName;
    const openSigner = async () => {
      if (values.fork) return rpc.getSigner(0);
      assert.ok(
        values.broadcast && process.env.SEAL_DEPLOYER_PRIVATE_KEY,
        "Set SEAL_DEPLOYER_PRIVATE_KEY",
      );
      return new Wallet(process.env.SEAL_DEPLOYER_PRIVATE_KEY, rpc);
    };
    if (margin) {
      if (values.fork || values.broadcast)
        assert.ok(values.budget, "Set --budget in ETH");
      return await runMarginRelease(network, rpc, margin, {
        directory,
        commit,
        identity,
        live,
        checking,
        signer: openSigner,
        budget: parseEther(values.budget ?? "0"),
        limit: parseUnits(values["max-gwei"] ?? network.maxGwei, "gwei"),
        mode:
          values.fork || values.broadcast
            ? "deploy"
            : values.verify
              ? "verify"
              : values.finalize
                ? "finalize"
                : "preflight",
      });
    }
    assert.ok(creationArtifacts);
    const readCandidate = values.verify || values.finalize;
    const head = await anchor(
      rpc,
      readCandidate && live ? "finalized" : "latest",
    );
    const selected =
      values.block === undefined
        ? head
        : await anchor(rpc, commonBlock([head], Number(values.block)));
    const preflight = {
      commit,
      planSha256,
      target: identity,
      chainId,
      poolManager,
      ...(live ? { deployer: network.deployer } : {}),
      dependencyCount: dependencies.length,
      creationCount: creationArtifacts.size,
      positions: positions.length,
    };
    if (!readCandidate) {
      checking(
        "verifying the network checkpoint, dependency pins, reserves and manager Safe",
      );
      await verifyProductionNetwork(rpc, network, selected.number);
      assert.deepEqual(
        await anchor(rpc, selected.number),
        selected,
        "Preflight block changed",
      );
      console.log(JSON.stringify(preflight));
    }
    if (!readCandidate && !values.broadcast && !values.fork) return;
    if (readCandidate)
      assert.ok(
        existsSync(join(directory, "deployment-candidate.json")),
        "Missing candidate",
      );
    checking("locking the deployment directory");
    lock = await lockDeploymentRun(directory);
    if (readCandidate) {
      checking("reading the original public deployment candidate");
      const candidate: Candidate = JSON.parse(
        await readFile(join(directory, "deployment-candidate.json"), "utf8"),
      );
      assert.deepEqual(
        candidate.release,
        preflight,
        "Candidate profile, network or commit changed",
      );
      const { config, receipts } = candidate;
      const bytes = await readFile(join(directory, "safe-launch.json"));
      checking(
        "verifying canonical creations, runtimes and Safe registration state",
      );
      const report = await inspectCandidate(
        rpc,
        candidate,
        identity,
        selected,
        !!values.finalize,
        { bytes, nonce },
        network,
      );
      if (values.block !== undefined) {
        // An earlier block passes over a changed external pin, never the
        // manager Safe: its modules, guards, owners and threshold must still
        // meet the policy at the head.
        checking("verifying the manager Safe at the head");
        await verifyManagerSafe(rpc, network, head.number);
      }
      const first = await retry(() =>
        rpc.getTransaction(receipts.transactions[0].hash),
      );
      assert.ok(first, "Missing first creation");
      const expected = await expectedCreations(
        root,
        creationArtifacts,
        network,
        receipts.deployer,
        first.nonce,
      );
      assert.deepEqual(
        config.codeHashes,
        Object.fromEntries(expected.runtimes),
        "Expected runtime inventory differs",
      );
      const summary = {
        verifiedBlock: selected.number,
        hash: selected.hash,
        finalized: live,
        active: !!values.finalize,
        pool: config.pool,
        owners: report.owners,
        threshold: report.threshold,
        launch: report.launch,
      };
      if (!values.finalize) {
        console.log(JSON.stringify(summary));
        return;
      }
      checking("checking the wallet checkpoint and public site endpoints");
      const checkpoint = await rpc.getBlock(config.deploymentBlock);
      const creation = receipts.transactions.find(
        (tx) => tx.step === "SealPool",
      )!;
      assert.ok(
        checkpoint && checkpoint.hash === creation.blockHash,
        "Pool creation block changed",
      );
      const site = JSON.parse(await readFile(values.site!, "utf8"));
      const walletRpc = live ? site.rpcUrl : endpoint;
      for (const url of [walletRpc, site.relayerUrl]) {
        const parsed = new URL(url);
        assert.ok(
          (live
            ? parsed.protocol === "https:" && !isLoopback(url)
            : isLoopback(url) &&
              ["http:", "https:"].includes(parsed.protocol)) &&
            !parsed.search &&
            !parsed.hash &&
            !parsed.username &&
            !parsed.password,
          "Use reviewed public endpoints",
        );
      }
      for (const observed of new Set([selected, head]))
        assert.deepEqual(
          await anchor(rpc, observed.number),
          observed,
          "Finalization block changed",
        );
      checking("writing the release records");
      await output("deployment-receipts.json", {
        ...receipts,
        release: {
          ...preflight,
          launchPositions: positions,
          intentFillFeeBps: 0,
        },
      });
      await output("relayer-pins.json", {
        version: 1,
        chainId,
        pool: config.pool,
        codeHashes: {
          ...config.codeHashes,
          ...Object.fromEntries(
            dependencies.map((pin) => [getAddress(pin.address), pin.codeHash]),
          ),
        },
      });
      await output("mainnet-config.json", {
        version: 1,
        local: !live,
        ...(target.kind === "fork"
          ? {
              fork: {
                chainId,
                blockNumber: target.forkBlock,
                blockHash: target.forkBlockHash,
              },
            }
          : {}),
        chainId,
        chainName: chainId === 1 ? "Ethereum" : "Base",
        ...(network.gasPriceOracle
          ? {
              networkFees: {
                model: "op-stack",
                gasPriceOracle: network.gasPriceOracle,
              },
            }
          : {}),
        deploymentId: networkName + "-" + config.pool.toLowerCase(),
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
        sealPool: { ...config, positions },
        codeHashes: config.codeHashes,
      });
      console.log(JSON.stringify(summary));
      return;
    }
    checking("checking the deployment budget and fee limit");
    assert.ok(values.budget, "Set --budget in ETH");
    const budget = parseEther(values.budget);
    const limit = parseUnits(values["max-gwei"] ?? network.maxGwei, "gwei");
    checking("opening the deployment signer");
    const signer = await openSigner();
    checking("reconciling the signed journal and deployment plan");
    const { deployed, journal, deployer } = await deployProductionContracts(
      rpc,
      signer,
      root,
      creationArtifacts,
      network,
      { directory, commit, identity, live, budget, limit, checking },
    );
    const receipts: Receipts = {
      chainId,
      deployer,
      pool: deployed.config.pool,
      contracts: deployed.journal,
      transactions: journal.record.steps.map(
        ({ step, address, block, blockHash, hash, gasUsed }) => ({
          step,
          address: address!,
          block: block!,
          blockHash: blockHash!,
          hash,
          gasUsed: gasUsed!,
        }),
      ),
    };
    checking("confirming the full deployment and listing state");
    const block = await anchor(rpc, "latest");
    const candidate = { config: deployed.config, receipts, release: preflight };
    // A rerun after activation must never generate another listing batch.
    const active =
      Boolean(journal.record.completedAt) &&
      (await deployed.pool.registered(positions[0].id, {
        blockTag: block.number,
      }));
    await inspectCandidate(
      rpc,
      candidate,
      identity,
      block,
      active,
      undefined,
      network,
    );
    if (active) {
      console.log("Deployment already complete and activated.");
      return;
    }
    checking("recording the verified deployment and unsigned Safe batch");
    await output("deployment-candidate.json", candidate);
    await output(
      "safe-launch.json",
      listingFile(deployed.config.pool, poolManager, positions, chainId),
    );
    await journal.complete();
    console.log(
      "Deployment recorded in " +
        relative(root, directory) +
        ". Deposits remain closed pending Safe activation.",
    );
  } finally {
    await lock?.close();
    rpc.destroy();
  }
}
