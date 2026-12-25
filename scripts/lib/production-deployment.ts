/** The only production write path. Every step must be an independently pinned CREATE. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  Transaction,
  formatEther,
  keccak256,
  type JsonRpcProvider,
  type Signer,
  type TransactionRequest,
  type TransactionReceipt,
} from "ethers";
import ethereum from "../../seal-pool/packages/contracts/deployments/profiles/ethereum.json" with { type: "json" };
import { checkInitcode } from "../release/ethereum-creations.ts";
import { isTransient, readChainRules, retry, sleep } from "./deploy-chain.ts";
import { rpcErrorMessage } from "./deploy-gas.ts";
import {
  DeploymentJournal,
  JOURNAL_FILE,
  checkSavedDeployment,
  type JournalStep,
} from "./deploy-journal.ts";
import {
  baseFeeReserve,
  deploymentFees,
  deploymentGasLimit,
  includedCost,
  waitForGas,
} from "./production-fees.ts";
import {
  verifyProductionNetwork,
  type ProductionProfile,
} from "./production-profile.ts";
import { expectedCreations, verifyCreation } from "./production-runtime.ts";
import type { SealArtifact } from "./seal-artifacts.ts";
import { deploySealPool } from "./seal-deployment.ts";

const poolPins = ethereum.deployment.creationCodeHashes;

/**
 * A run must finish before the chain adopts Amsterdam (Glamsterdam). Under
 * EIP-8037 state pricing the largest creations exceed the block and
 * transaction gas limits, so a run started afterwards cannot finish. A run
 * whose journal in `directory` already records a step may resume.
 */
export async function assertRunCanStart(
  rpc: JsonRpcProvider,
  directory?: string,
) {
  if (directory) {
    const journal = await readFile(join(directory, JOURNAL_FILE), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (journal && JSON.parse(journal).steps?.length) return;
  }
  const { amsterdamHeader } = await readChainRules(rpc);
  assert.ok(
    !amsterdamHeader,
    "The chain's headers carry Amsterdam (Glamsterdam) fields. Under EIP-8037 the largest creations exceed the gas limits, so a new run cannot finish.",
  );
}

export function checkJournalOrder(
  steps: JournalStep[],
  firstNonce: number,
  order: readonly string[] = Object.keys(poolPins),
) {
  assert.ok(
    Number.isSafeInteger(firstNonce) &&
      firstNonce >= 0 &&
      Number.isSafeInteger(firstNonce + order.length) &&
      steps.length <= order.length,
    "Invalid starting nonce or journal length",
  );
  for (const [i, step] of steps.entries()) {
    assert.ok(
      step.kind === "deploy" &&
        step.contract === step.step &&
        step.step === order[i] &&
        step.nonce === firstNonce + i &&
        ["signed", "sent", "confirmed"].includes(step.status),
      "Unexpected deployment order or nonce",
    );
  }
}

/** If the node accepted a transaction but the reply was lost, look up its
 * exact hash before retrying. Never ask the signer for replacement bytes. */
export async function broadcastCreation(
  rpc: Pick<JsonRpcProvider, "getTransaction" | "broadcastTransaction">,
  raw: string,
  check: () => Promise<void>,
  pause = sleep,
) {
  const hash = keccak256(raw);
  for (let attempt = 1; ; attempt++) {
    await check();
    try {
      const result = await rpc.broadcastTransaction(raw);
      assert.equal(result.hash, hash, "Unexpected transaction hash");
      return;
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      const message = rpcErrorMessage(error);
      const feeChanged =
        /(?:max fee per gas|fee cap).*?(?:less than|below|lower than).*?base fee/i.test(
          message,
        );
      if (
        isTransient(error) ||
        feeChanged ||
        /already known|nonce too low/i.test(message)
      ) {
        const known = await retry(() => rpc.getTransaction(hash));
        if (known?.hash === hash) return;
        if (attempt < 4 && (isTransient(error) || feeChanged)) {
          await pause(attempt * 2000);
          if ((await retry(() => rpc.getTransaction(hash)))?.hash === hash)
            return;
          continue;
        }
      }
      throw error;
    }
  }
}

export type ProductionRun = {
  directory: string;
  commit: string;
  identity: string;
  live: boolean;
  budget: bigint;
  limit: bigint;
  checking: (step: string) => void;
};

export async function deployProductionContracts(
  rpc: JsonRpcProvider,
  signer: Signer,
  root: string,
  creationArtifacts: ReadonlyMap<string, SealArtifact>,
  target: ProductionProfile,
  run: ProductionRun,
) {
  return deployPinnedCreations(rpc, signer, target, run, {
    pins: poolPins,
    digest: target.planSha256(run.commit),
    prepare: async (deployer, firstNonce) => ({
      ...(await expectedCreations(
        root,
        creationArtifacts,
        target,
        deployer,
        firstNonce,
      )),
      deploy: (submit) =>
        deploySealPool(
          rpc,
          signer,
          root,
          {
            poolManager: target.poolManager,
            weth: target.weth,
            aavePool: target.aavePool,
            creationArtifacts,
          },
          submit,
        ),
    }),
  });
}

/** A separate journal for each reviewed CREATE sequence. The optional margin
 * extension never changes the core release digest or its creation order. */
export async function deployPinnedCreations<
  T extends { config: { codeHashes: Record<string, string> } },
>(
  rpc: JsonRpcProvider,
  signer: Signer,
  target: ProductionProfile,
  run: ProductionRun,
  plan: {
    pins: Record<string, string>;
    digest: string;
    prepare: (
      deployer: string,
      firstNonce: number,
    ) => Promise<{
      at: (name: string) => string;
      runtimes: Map<string, string>;
      args: Record<string, (string | bigint)[]>;
      descendants?: Map<string, string[]>;
      deploy: (
        submit: (
          name: string,
          kind: "deploy" | "call",
          tx: TransactionRequest,
        ) => Promise<TransactionReceipt>,
      ) => Promise<T>;
    }>;
  },
) {
  const { pins } = plan;
  const order = Object.keys(pins);
  const { poolManager, chainId, gasPriceOracle, profile } = target;
  const { directory, commit, identity, live, budget, limit } = run;
  const deployer = await signer.getAddress();
  assert.notEqual(deployer, poolManager);
  if (live)
    assert.equal(
      deployer,
      target.deployer,
      "Signing account differs from the production deployer",
    );
  assert.ok(budget > 0n && limit > 1n, "Invalid gas budget or price limit");
  const hasRecords = [
    "deployment-candidate.json",
    "safe-launch.json",
    "deployment-receipts.json",
    "margin-receipts.json",
    "mainnet-config.json",
  ].some((file) => existsSync(join(directory, file)));
  assert.ok(
    existsSync(join(directory, JOURNAL_FILE)) || !hasRecords,
    "Restore the original journal before resuming",
  );
  const journal = await DeploymentJournal.open(directory, rpc, {
    chainId,
    deployer,
    plan: plan.digest,
    commit,
    target: identity,
  });
  assert.equal(journal.record.commit, commit, "Deployment revision changed");
  const { steps } = journal.record;
  if (hasRecords || journal.record.completedAt)
    assert.equal(
      steps.length,
      order.length,
      "Incomplete journal alongside deployment records",
    );
  const firstNonce = steps.length
    ? steps[0].nonce!
    : await retry(() => rpc.getTransactionCount(deployer, "latest"));
  checkJournalOrder(steps, firstNonce, order);
  const expected = await plan.prepare(deployer, firstNonce);
  assert.deepEqual(
    Object.keys(expected.args),
    order,
    "Wrong production creation order",
  );
  const cap = profile.deployment.txGasCap;
  const sample = () => deploymentFees(rpc, chainId, live);
  let spent = 0n;
  let index = 0;
  let lastCheck = Date.now();
  let checkedPool = false;
  await journal.recheck();

  async function submit(
    name: string,
    kind: "deploy" | "call",
    tx: TransactionRequest,
  ) {
    run.checking("checking the planned creation of " + name);
    const role = order[index];
    const nonce = firstNonce + index;
    assert.ok(
      kind === "deploy" &&
        name === role &&
        tx.to == null &&
        !tx.value &&
        tx.data,
      "Unexpected production transaction",
    );
    checkInitcode(tx.data, pins[role], expected.args[role]);
    const saved = steps[index];
    if (saved) {
      checkSavedDeployment(saved, tx, deployer, BigInt(chainId), limit - 1n);
      assert.ok(
        Transaction.from(saved.raw!).gasLimit <= BigInt(cap),
        "Saved gas exceeds transaction limit",
      );
    }
    async function checkSend(signed: Transaction) {
      assert.ok(
        signed.chainId === BigInt(chainId) &&
          signed.nonce === nonce &&
          signed.data === tx.data &&
          signed.to === null &&
          signed.value === 0n &&
          signed.type === 2,
        "Signed creation differs from the plan",
      );
      const bid = {
        maxFeePerGas: signed.maxFeePerGas!,
        maxPriorityFeePerGas: signed.maxPriorityFeePerGas!,
      };
      await waitForGas(limit, sample, bid);
      if (
        Date.now() - lastCheck > 60_000 ||
        (role === "SealPool" && !checkedPool)
      ) {
        await verifyProductionNetwork(
          rpc,
          target,
          await retry(() => rpc.getBlockNumber()),
        );
        lastCheck = Date.now();
        if (role === "SealPool") checkedPool = true;
      }
      const previous = steps[index - 1];
      const [latest, pending, balance, extra, parent] = await retry(() =>
        Promise.all([
          rpc.getTransactionCount(deployer, "latest"),
          rpc.getTransactionCount(deployer, "pending"),
          rpc.getBalance(deployer, "latest"),
          gasPriceOracle ? baseFeeReserve(rpc, gasPriceOracle, signed) : 0n,
          previous ? rpc.getBlock(previous.block!) : null,
        ]),
      );
      if (previous)
        assert.ok(
          parent &&
            parent.hash === previous.blockHash &&
            parent.transactions.includes(previous.hash),
          "Previous creation was reorganized. Resume with the same journal.",
        );
      assert.ok(
        latest === nonce && pending === nonce,
        "Unexpected deployer nonce. Check pending transactions and the journal.",
      );
      const reserve = signed.gasLimit * bid.maxFeePerGas + extra;
      assert.ok(
        spent + reserve <= budget,
        "Step exceeds the cumulative deployment budget: " + name,
      );
      assert.ok(
        balance >= reserve,
        "Insufficient deployer balance for " + name,
      );
    }

    run.checking("signing or confirming " + name);
    const receipt = await journal.submit(
      name,
      "deploy",
      name,
      {
        async sign() {
          const bid = await waitForGas(limit, sample);
          const [estimate, block] = await retry(() =>
            Promise.all([
              rpc.estimateGas({ ...tx, from: deployer }),
              rpc.getBlock("latest"),
            ]),
          );
          assert.ok(block, "Missing head during gas estimation");
          const gasLimit = deploymentGasLimit(estimate, cap, block.gasLimit);
          const request = {
            type: 2,
            data: tx.data!,
            chainId,
            nonce,
            gasLimit,
            ...bid,
          };
          const unsigned = Transaction.from(request);
          await checkSend(unsigned);
          const raw = await signer.signTransaction(request);
          const signed = Transaction.from(raw);
          assert.ok(
            signed.from === deployer &&
              signed.unsignedSerialized === unsigned.unsignedSerialized,
            "Signer changed deployment",
          );
          return { raw, hash: keccak256(raw), nonce };
        },
        async broadcast(raw) {
          // Runs for a new transaction and for saved bytes missing from the RPC.
          const signed = Transaction.from(raw);
          assert.equal(signed.from, deployer);
          await broadcastCreation(rpc, raw, async () => {
            run.checking(
              "rechecking gas, budget and account state for " + name,
            );
            await checkSend(signed);
            run.checking("submitting " + name);
          });
          console.error("Submitted " + name + " " + signed.hash);
          run.checking("waiting for a confirmed receipt for " + name);
        },
      },
      live ? profile.deployment.confirmations : 1,
    );
    run.checking("verifying the receipt and runtime of " + name);
    const step = steps[index++];
    const signed = Transaction.from(step.raw!);
    assert.ok(
      receipt.gasUsed > 0n &&
        receipt.gasUsed <= signed.gasLimit &&
        receipt.gasPrice >= 0n &&
        receipt.gasPrice <= signed.maxFeePerGas! &&
        step.gasUsed === receipt.gasUsed.toString() &&
        step.address === receipt.contractAddress,
      name + " receipt does not match the signed gas limits and journal",
    );
    await verifyCreation(rpc, expected, name, receipt, step.hash, deployer);
    for (const child of expected.descendants?.get(expected.at(name)) ?? []) {
      const code = await retry(() => rpc.getCode(child, receipt.blockNumber));
      assert.equal(
        keccak256(code),
        expected.runtimes.get(child),
        "Unexpected runtime of " + name + " child",
      );
    }
    spent += await includedCost(rpc, receipt, gasPriceOracle, live);
    assert.ok(spent <= budget, "Confirmed costs exceed the deployment budget");
    console.error(
      "Verified " +
        name +
        " at " +
        receipt.contractAddress +
        " in block " +
        receipt.blockNumber +
        ". Spent " +
        formatEther(spent) +
        " of " +
        formatEther(budget) +
        " ETH.",
    );
    return receipt;
  }

  const deployed = await expected.deploy(submit);
  assert.equal(index, order.length);
  assert.deepEqual(
    deployed.config.codeHashes,
    Object.fromEntries(expected.runtimes),
    "Deployed code differs from the plan",
  );
  assert.deepEqual(
    await journal.recheck(),
    [],
    "Creation history changed. Resume with the same journal.",
  );
  return { deployed, journal, deployer };
}
