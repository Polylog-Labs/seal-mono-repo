/** Exercise the actual CLI on an isolated Ethereum or Base fork. Every transaction stays on Anvil. */
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import {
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
  Interface,
  ZeroAddress,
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
import { freePort } from "../../lib/local-postgres.ts";
import { productionProfile } from "../../lib/production-profile.ts";
import poolAbi from "../../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import { activateOnFork } from "../support/fork-activation.ts";
import { JOURNAL_FILE } from "../../lib/deploy-journal.ts";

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
try {
  const signer = await rpc.getSigner(0);
  const account = await signer.getAddress();
  const read = async (file: string) =>
    JSON.parse(await readFile(join(run, file), "utf8"));
  // Create a real SafeL2 through the canonical proxy factory on the local Base fork.
  const managerArgs: string[] = [];
  if (name === "base") {
    const factoryAddress = "0x14F2982D601c9458F93bd70B218933A6f8165e7b";
    assert.equal(
      keccak256(await rpc.getCode(factoryAddress)),
      "0x967dae4cda22b0c9ef7f31b010bdc1ceb0af9904b0c3dc060b5302e4c18a4529",
    );
    const factory = new Contract(
      factoryAddress,
      ["function createProxyWithNonce(address,bytes,uint256) returns(address)"],
      await rpc.getSigner(3),
    );
    const setup = new Interface([
      "function setup(address[],uint256,address,bytes,address,address,uint256,address)",
    ]);
    const owners = await Promise.all(
      [1, 2].map(async (n) => (await rpc.getSigner(n)).getAddress()),
    );
    const init = setup.encodeFunctionData("setup", [
      owners,
      2,
      ZeroAddress,
      "0x",
      ZeroAddress,
      ZeroAddress,
      0,
      ZeroAddress,
    ]);
    const args = [base.deployment.safeL2.address, init, 0];
    const safe = await factory.createProxyWithNonce.staticCall(...args);
    assert.equal(
      (await (await factory.createProxyWithNonce(...args)).wait()).status,
      1,
    );
    managerArgs.push("--pool-manager", safe);
  }
  const target = productionProfile(name, managerArgs[1]);
  const env = { PATH: process.env.PATH, HOME: home, [rpcVar]: anvil.url };
  const cli = [
    "--experimental-strip-types",
    "scripts/deploy/" + name + ".ts",
    "--directory",
    run,
    ...managerArgs,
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
  assert.equal(preflight.creationCount, 18);
  const before = await rpc.getTransactionCount(account);
  const limit = parseUnits(target.maxGwei, "gwei");

  function mustStop(params: string[], reason: RegExp) {
    const result = spawnSync(process.execPath, params, {
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
  }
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
    ...managerArgs,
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
  const { activation, safeTxHash } = await activateOnFork(
    anvil.url,
    rpc,
    signer,
    pool,
    batch,
  );
  assert.equal(safeTxHash, review.launch.safeTxHash);
  const nonce = ["--nonce", review.launch.nonce];
  const after = JSON.parse(invoke([...compare, "--activated", ...nonce]));
  assert.equal(after.launch.execution, activation.hash);
  assert.equal(after.launch.safeTxHash, safeTxHash);
  assert.equal(after.candidateSha256, review.candidateSha256);
  const site = join(run, "site.json");
  await writeFile(
    site,
    JSON.stringify({ relayerUrl: "http://127.0.0.1:8787" }),
  );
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
  console.log(
    name +
      " passed: 18 signed transactions, 21 runtimes, " +
      target.positions.length +
      " positions activated through the Safe, idle and Aave deposits",
  );
} finally {
  rpc.destroy();
  await anvil.stop();
  await rm(run, { recursive: true, force: true });
}
