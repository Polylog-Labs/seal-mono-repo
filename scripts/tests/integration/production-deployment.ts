/** Exercise the actual CLI on an isolated Ethereum or Base fork. Every transaction stays on Anvil. */
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { DEPOSIT_ADDRESS_FACTORY, depositAddressOf } from "@seal-pool/sdk";
import {
  Contract,
  ZeroAddress,
  getAddress,
  id,
  keccak256,
  toQuantity,
  Transaction,
  parseUnits,
  parseEther,
  ZeroHash,
  zeroPadValue,
} from "ethers";
import base from "../../../seal-pool/packages/contracts/deployments/profiles/base.json" with { type: "json" };
import ethereum from "../../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import { connect, resolveAnvil, startAnvil } from "../../lib/deploy-chain.ts";
import { verifyMainnetDeployment } from "../../build/mainnet-deployment.ts";
import { freePort } from "../../lib/local-postgres.ts";
import { productionProfile } from "../../lib/production-profile.ts";
import poolAbi from "../../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import { activateOnFork } from "../support/fork-activation.ts";
import { JOURNAL_FILE } from "../../lib/deploy-journal.ts";

/** Serve the fork with the header fields that Amsterdam (Glamsterdam) adds. */
async function amsterdamHeaders(upstream: string) {
  const server = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      const reply = await (
        await fetch(upstream, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        })
      ).json();
      for (const item of [reply].flat())
        if (item?.result?.parentHash)
          Object.assign(item.result, {
            blockAccessListHash: ZeroHash,
            slotNumber: "0x1",
          });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(reply));
    } catch {
      response.writeHead(502).end();
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return { url: "http://127.0.0.1:" + port, close: () => server.close() };
}

const {
  positionals: [name],
  values,
} = parseArgs({
  allowPositionals: true,
  options: { block: { type: "string" } },
});
assert.ok(name === "base" || name === "ethereum", "Select base or ethereum");
const profile = name === "base" ? base : ethereum;
const rpcVar = profile.rpcEnvironment;
const forkBlock = Number(values.block ?? profile.forkBlock);
assert.ok(Number.isSafeInteger(forkBlock) && forkBlock >= profile.forkBlock);
const home = resolve(".local", "production-forks", name);
await mkdir(home, { recursive: true, mode: 0o700 });
const run = await mkdtemp(join(home, "run-"));
const anvil = await startAnvil({
  ...resolveAnvil(),
  forkUrl: process.env[rpcVar] || profile.publicRpc,
  chainId: profile.chainId,
  forkBlock,
  port: await freePort(),
  hardfork: "osaka",
  env: { PATH: process.env.PATH, HOME: home },
  extraArgs: ["--silent", "--mnemonic-random", "12"],
});
const rpc = connect(anvil.url, profile.chainId);
const amsterdam = await amsterdamHeaders(anvil.url);
try {
  const signer = await rpc.getSigner(0);
  const account = await signer.getAddress();
  const read = async (file: string) =>
    JSON.parse(await readFile(join(run, file), "utf8"));
  const target = productionProfile(name);
  const env = { PATH: process.env.PATH, HOME: home, [rpcVar]: anvil.url };
  const cli = [
    "--experimental-strip-types",
    "scripts/deploy/" + name + ".ts",
    "--directory",
    run,
  ];
  const args = [...cli, "--fork", "--budget", "1"];
  const invoke = (args: string[]) =>
    execFileSync(process.execPath, args, {
      env,
      encoding: "utf8",
      timeout: 180_000,
      stdio: ["ignore", "pipe", "inherit"],
    });
  const preflight = JSON.parse(invoke(cli));
  assert.equal(preflight.chainId, profile.chainId);
  assert.equal(preflight.poolManager, profile.authorities.poolManager);
  assert.notEqual(account, target.deployer);
  assert.equal(preflight.creationCount, 18);
  const before = await rpc.getTransactionCount(account);
  const limit = parseUnits(target.maxGwei, "gwei");

  function mustStop(params: string[], reason: RegExp) {
    const result = spawnSync(process.execPath, params, {
      env,
      encoding: "utf8",
      timeout: 180_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
  }
  // The Amsterdam proxy serves from this process, so wait for the CLI
  // without blocking the event loop.
  const viaAmsterdam = (params: string[]) =>
    new Promise<{ status: number | null; stderr: string }>((done, fail) => {
      const child = spawn(process.execPath, params, {
        env: { ...env, [rpcVar]: amsterdam.url },
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 180_000,
      });
      let stderr = "";
      child.stderr.on("data", (data) => {
        stderr += data;
      });
      child.on("error", fail);
      child.on("close", (status) => done({ status, stderr }));
    });
  const mineAt = async (fee: bigint) => {
    await rpc.send("anvil_setNextBlockBaseFeePerGas", [toQuantity(fee)]);
    await rpc.send("evm_mine", []);
  };
  await mineAt(limit / 3n);
  mustStop(
    [
      ...cli,
      "--broadcast",
      "--budget",
      "1",
      "--plan-sha256",
      preflight.planSha256,
    ],
    /live HTTPS/,
  );
  mustStop(
    [...cli, "--fork", "--budget", "0.000000001"],
    /cumulative deployment budget/,
  );
  assert.deepEqual((await read(JOURNAL_FILE)).steps, []);
  // After Glamsterdam the largest creations no longer fit. Preflight and a
  // run without recorded steps refuse to start.
  const unsent = await rpc.getTransactionCount(target.deployer, "pending");
  for (const params of [cli, args]) {
    const refused = await viaAmsterdam(params);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Amsterdam/);
  }
  assert.deepEqual((await read(JOURNAL_FILE)).steps, []);
  assert.equal(
    await rpc.getTransactionCount(target.deployer, "pending"),
    unsent,
  );

  // Hold the price at the ceiling, then lower it and pause mining after submission.
  await mineAt(limit);
  const child = spawn(process.execPath, args, {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  const stopped = new Promise((resolve) => child.once("exit", resolve));
  try {
    const deadline = Date.now() + 120_000;
    while (!stderr.includes("Waiting for gas")) {
      assert.ok(
        child.exitCode === null && Date.now() < deadline,
        "Expected gas wait. " + stderr,
      );
      await delay(100);
    }
    assert.deepEqual((await read(JOURNAL_FILE)).steps, []);
    assert.equal(await rpc.getTransactionCount(account, "pending"), before);
    console.log("Above the fee ceiling, no transaction was signed or sent");
    await mineAt(limit / 3n);
    await rpc.send("evm_setAutomine", [false]);
    for (;;) {
      assert.ok(
        child.exitCode === null && Date.now() < deadline,
        "Driver stopped before submitting its first creation. " + stderr,
      );
      const journal = await read(JOURNAL_FILE).catch(() => undefined);
      if (journal?.steps[0]?.status === "sent") break;
      await delay(100);
    }
  } finally {
    child.kill("SIGTERM");
    await stopped;
  }
  const first = (await read(JOURNAL_FILE)).steps[0];
  await rpc.send("evm_mine", []);
  await rpc.send("evm_setAutomine", [true]);
  const snapshot = await rpc.send("evm_snapshot", []);
  console.log("Resuming the interrupted deployment");
  invoke(args);
  const candidate = await read("deployment-candidate.json");
  assert.equal(candidate.receipts.transactions[0].hash, first.hash);
  assert.equal(candidate.receipts.contracts.length, 21);
  assert.equal(candidate.config.positions.length, 0);
  const batch = await read("safe-launch.json");
  assert.equal(batch.chainId, String(profile.chainId));
  assert.equal(batch.transactions.length, target.positions.length);
  const journal = await read(JOURNAL_FILE);
  assert.equal(journal.steps.length, 18);
  for (const step of journal.steps) {
    assert.equal(step.status, "confirmed");
    const signed = Transaction.from(step.raw);
    assert.ok(signed.maxFeePerGas! < limit && signed.to === null);
  }
  assert.equal(await rpc.getTransactionCount(account), before + 18);
  console.log(
    "Rechecking the completed run without sending another transaction",
  );
  const height = await rpc.getBlockNumber();
  const journalFile = join(run, JOURNAL_FILE);
  await rename(journalFile, journalFile + ".backup");
  try {
    mustStop(args, /Restore the original journal/);
  } finally {
    await rename(journalFile + ".backup", journalFile);
  }
  invoke(args);
  assert.equal(await rpc.getBlockNumber(), height);
  // A run that has recorded its steps can still resume after Glamsterdam.
  assert.equal((await viaAmsterdam(args)).status, 0);
  assert.equal(await rpc.getBlockNumber(), height);
  assert.deepEqual(await read("deployment-candidate.json"), candidate);
  assert.deepEqual(await read("safe-launch.json"), batch);
  console.log("Replacing the local branch after the first creation");
  assert.equal(await rpc.send("evm_revert", [snapshot]), true);
  await rpc.send("evm_increaseTime", [60]);
  await rpc.send("evm_mine", []);
  invoke(args);
  const resumed = await read("deployment-candidate.json");
  assert.deepEqual(resumed.config.codeHashes, candidate.config.codeHashes);
  assert.deepEqual(
    resumed.receipts.transactions.map((t: { hash: string }) => t.hash),
    candidate.receipts.transactions.map((t: { hash: string }) => t.hash),
  );
  assert.equal(await rpc.getTransactionCount(account), before + 18);
  assert.deepEqual(await read("safe-launch.json"), batch);
  for (const [i, tx] of resumed.receipts.transactions.entries()) {
    const old = candidate.receipts.transactions[i];
    assert.equal(tx.blockHash === old.blockHash, i === 0);
    assert.equal(
      (await rpc.getTransactionReceipt(tx.hash))?.blockHash,
      tx.blockHash,
    );
  }
  const verification = JSON.parse(invoke([...cli, "--verify"]));
  const compare = [
    "--experimental-strip-types",
    "scripts/release/" + name + "-candidate.ts",
    "--rehearsal",
    "--candidate",
    join(run, "deployment-candidate.json"),
    "--launch",
    join(run, "safe-launch.json"),
  ];
  const review = JSON.parse(invoke(compare));
  assert.deepEqual(verification.launch, review.launch);
  assert.equal(verification.active, false);
  assert.equal(verification.launch.execution, null);
  assert.equal(review.finalized, false);
  assert.equal(review.contracts, 21);
  const pool = new Contract(resumed.config.pool, poolAbi, signer);
  const amount = parseEther("1");
  const deposit = (mode: number) =>
    pool.deposit(
      ZeroAddress,
      amount,
      zeroPadValue("0x01", 32),
      mode,
      ZeroHash,
      { value: amount },
    );
  await assert.rejects(deposit(0), {
    data: pool.interface.encodeErrorResult("PositionNotRegistered", []),
  });
  const nonce = ["--nonce", review.launch.nonce];
  const site = join(run, "site.json");
  await writeFile(
    site,
    JSON.stringify({ relayerUrl: "http://127.0.0.1:8787" }),
  );
  // An owner's contract wallet or a relay can execute the batch through
  // another contract. Check and finalize that activation in a snapshot.
  const unlisted = await rpc.send("evm_snapshot", []);
  const relayed = await activateOnFork(
    anvil.url,
    rpc,
    signer,
    pool,
    batch,
    true,
  );
  const viaRelay = JSON.parse(invoke([...compare, "--activated", ...nonce]));
  assert.equal(viaRelay.launch.execution, relayed.activation.hash);
  assert.equal(viaRelay.launch.safeTxHash, review.launch.safeTxHash);
  const relayRun = join(run, "relayed");
  await mkdir(relayRun, { mode: 0o700 });
  for (const file of ["deployment-candidate.json", "safe-launch.json"])
    await copyFile(join(run, file), join(relayRun, file));
  assert.deepEqual(
    JSON.parse(
      invoke([
        ...cli.slice(0, -1),
        relayRun,
        "--finalize",
        "--site",
        site,
        ...nonce,
      ]),
    ).launch,
    viaRelay.launch,
  );
  assert.equal(await rpc.send("evm_revert", [unlisted]), true);
  const { activation, safeTxHash } = await activateOnFork(
    anvil.url,
    rpc,
    signer,
    pool,
    batch,
  );
  assert.equal(safeTxHash, review.launch.safeTxHash);
  const after = JSON.parse(invoke([...compare, "--activated", ...nonce]));
  assert.equal(after.launch.execution, activation.hash);
  assert.equal(after.launch.safeTxHash, safeTxHash);
  assert.equal(after.candidateSha256, review.candidateSha256);
  const finalize = [...cli, "--finalize", "--site", site, ...nonce];
  assert.deepEqual(JSON.parse(invoke(finalize)).launch, after.launch);
  const config = await read("mainnet-config.json");
  assert.deepEqual(config.sealPool.positions, target.positions);
  assert.equal(config.local, true);
  assert.equal(config.chainId, profile.chainId);
  const head = await rpc.getBlockNumber();
  invoke(args);
  assert.deepEqual(await read("safe-launch.json"), batch);
  assert.deepEqual(await read("deployment-candidate.json"), resumed);
  assert.deepEqual(
    JSON.parse(invoke([...cli, "--finalize", "--site", site])).launch,
    after.launch,
  );
  assert.equal(await rpc.getBlockNumber(), head);
  assert.deepEqual(await read("mainnet-config.json"), config);
  // Records may name only contracts that the release deployer created from
  // the pinned initcode, even when every record agrees with the chain.
  const stranger = await rpc.getSigner(5);
  const foreign = (await (
    await stranger.sendTransaction({ data: "0x6002600c60003960026000f333ff" })
  ).wait())!;
  const forgedAddress = getAddress(foreign.contractAddress!);
  const foreignCode = await rpc.getCode(forgedAddress);
  const forgedHash = keccak256(foreignCode);
  const [forgedConfig, forgedPins, forgedReceipts] = await Promise.all(
    [
      "mainnet-config.json",
      "relayer-pins.json",
      "deployment-receipts.json",
    ].map(read),
  );
  const genuine = getAddress(forgedConfig.sealPool.depositAdapter);
  forgedConfig.sealPool.depositAdapter = forgedAddress;
  for (const table of [
    forgedConfig.codeHashes,
    forgedConfig.sealPool.codeHashes,
    forgedPins.codeHashes,
  ]) {
    delete table[genuine];
    table[forgedAddress] = forgedHash;
  }
  const creation = {
    address: forgedAddress,
    hash: foreign.hash,
    block: foreign.blockNumber,
  };
  Object.assign(
    forgedReceipts.contracts.find(
      (row: { name: string }) => row.name === "DepositAdapter",
    ),
    {
      ...creation,
      gas: foreign.gasUsed.toString(),
      codeHash: forgedHash,
      runtimeBytes: (foreignCode.length - 2) / 2,
    },
  );
  Object.assign(
    forgedReceipts.transactions.find(
      (row: { step: string }) => row.step === "DepositAdapter",
    ),
    {
      ...creation,
      blockHash: foreign.blockHash,
      gasUsed: foreign.gasUsed.toString(),
    },
  );
  const forged = join(run, "forged");
  await mkdir(forged, { mode: 0o700 });
  for (const [file, value] of Object.entries({
    "mainnet-config.json": forgedConfig,
    "relayer-pins.json": forgedPins,
    "deployment-receipts.json": forgedReceipts,
  }))
    await writeFile(join(forged, file), JSON.stringify(value));
  await assert.rejects(
    verifyMainnetDeployment(forged, undefined, true, name),
    /Different deployment signer/,
  );
  // A pinned external contract can change after activation. Finalization then
  // uses an earlier block, after the activation and before the change.
  const activated = await rpc.getBlockNumber();
  const unchanged = await rpc.send("evm_snapshot", []);
  // Anvil applies state overrides to the newest block, so seal it first.
  await rpc.send("evm_mine", []);
  const aave = target.dependencies.find(
    (pin) => getAddress(pin.address) === target.aavePool,
  );
  assert.ok(aave && "implementation" in aave);
  const upgraded = getAddress("0x" + "a1".repeat(20));
  await rpc.send("anvil_setCode", [
    upgraded,
    await rpc.getCode(aave.implementation.address),
  ]);
  await rpc.send("anvil_setStorageAt", [
    aave.address,
    aave.implementation.slot,
    zeroPadValue(upgraded, 32),
  ]);
  await rpc.send("evm_mine", []);
  mustStop(finalize, /External dependency mismatch/);
  const earlier = JSON.parse(
    invoke([...finalize, "--block", String(activated)]),
  );
  assert.equal(earlier.verifiedBlock, activated);
  assert.deepEqual(earlier.launch, after.launch);
  assert.deepEqual(await read("mainnet-config.json"), config);
  // The earlier block never passes over the manager Safe. A guard added after
  // the activation stops finalization at the head.
  await rpc.send("anvil_setStorageAt", [
    target.poolManager,
    id("guard_manager.guard.address"),
    zeroPadValue(upgraded, 32),
  ]);
  await rpc.send("evm_mine", []);
  mustStop(
    [...finalize, "--block", String(activated)],
    /Pool manager Safe failed verification/,
  );
  assert.deepEqual(await read("mainnet-config.json"), config);
  assert.equal(await rpc.send("evm_revert", [unchanged]), true);
  const factory = config.sealPool.depositAddressFactory;
  const addresses = new Contract(factory, DEPOSIT_ADDRESS_FACTORY, rpc);
  for (const { id, mode } of target.positions) {
    const terms = {
      position: id,
      precommitment: zeroPadValue("0x01", 32),
      hint: ZeroHash,
      maxFee: 1n,
      maxFeeBps: 1,
      rescuer: account,
    };
    if (mode === "idle") {
      assert.equal(
        await addresses.addressOf(terms),
        depositAddressOf({ factory, terms }),
      );
    } else {
      await assert.rejects(addresses.addressOf(terms), {
        data: DEPOSIT_ADDRESS_FACTORY.encodeErrorResult(
          "IdlePositionRequired",
          [id],
        ),
      });
    }
  }
  for (const mode of [0, 1]) {
    assert.equal((await (await deposit(mode)).wait()).status, 1);
    const position = target.positions.find(
      (p) => p.token === ZeroAddress && p.mode === (mode ? "aave" : "idle"),
    );
    assert.ok(position && (await pool.totalShares(position.id)) > 0n);
  }
  assert.equal(await pool.nextIndex(), 2n);
  assert.equal((await (await pool.commitRoot()).wait()).status, 1);
  assert.equal(await pool.knownRoot(await pool.currentRoot()), true);
  // Add margin to the already activated pool, then replace it. Each release
  // owns its own journal. A retry can never replace a previously signed step.
  let source = "mainnet-config.json";
  for (const generation of [1, 2]) {
    const directory = "margin-" + generation;
    const plan = [
      ...cli.slice(0, -1),
      join(run, directory),
      "--margin",
      join(run, source),
    ];
    const initial = await rpc.getTransactionCount(account);
    const draft = JSON.parse(invoke(plan));
    assert.equal(draft.pool, config.pool);
    assert.equal(draft.initialFeeBps, 2);
    assert.deepEqual(draft.creations, [
      "MarginFees",
      "SealPublicMarginAdapter",
      "SealPoolMarginAdapter",
      "SealMarginSponsor",
    ]);
    assert.equal(await rpc.getTransactionCount(account), initial);
    const fork = [...plan, "--fork", "--budget", "1"];
    const deployed = JSON.parse(invoke(fork));
    assert.equal(
      Object.keys(deployed.margin.codeHashes).length,
      name === "ethereum" ? 8 : 6,
    );
    assert.deepEqual(JSON.parse(invoke(fork)).margin, deployed.margin);
    const verified = JSON.parse(invoke([...plan, "--verify"]));
    assert.deepEqual(verified.margin[0], deployed.margin);
    assert.deepEqual(
      JSON.parse(invoke([...plan, "--finalize"])).margin,
      verified.margin,
    );
    assert.equal(
      await rpc.getTransactionCount(account),
      initial + draft.creations.length,
    );
    const next = await read(join(directory, "mainnet-config.json"));
    const { marginAdapters, ...unchanged } = next.sealPool;
    assert.deepEqual({ ...next, sealPool: unchanged }, config);
    assert.equal(marginAdapters.length, generation);
    assert.equal(marginAdapters[0].open, true);
    if (generation > 1)
      assert.deepEqual(marginAdapters[1], {
        ...(await read(source)).sealPool.marginAdapters[0],
        open: false,
      });
    for (const file of ["deployment-receipts.json", "relayer-pins.json"]) {
      await copyFile(join(run, file), join(run, directory, file));
    }
    const checked = await verifyMainnetDeployment(
      join(run, directory),
      undefined,
      true,
      name,
    );
    assert.equal(checked.chainId, profile.chainId);
    assert.ok(
      checked.contracts.some((c) => c.address === marginAdapters[0].sponsor),
    );
    source = join(directory, "mainnet-config.json");
  }
  assert.deepEqual(await read("mainnet-config.json"), config);
  console.log(
    name +
      " passed: 18 signed transactions, 21 runtimes, " +
      target.positions.length +
      " positions activated through the Safe, idle and Aave deposits, two independent margin generations",
  );
} finally {
  amsterdam.close();
  rpc.destroy();
  await anvil.stop();
  await rm(run, { recursive: true, force: true });
}
