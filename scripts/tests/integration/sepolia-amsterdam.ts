/**
 * Price the RC2 fork deployment with Geth's Amsterdam transition tool.
 * Only the fork's public test account is used. Upstream supplies headers and
 * system contract code. Each transaction executes offline in a separate block.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  Transaction,
  Wallet,
  encodeRlp,
  keccak256,
  parseEther,
  toQuantity,
} from "ethers";
import publicNetwork from "../../../config/sepolia/testnet-config.json" with { type: "json" };
import pins from "../../../seal-pool/packages/contracts/deployments/profiles/sepolia-create-gas-rc2.json" with { type: "json" };
import { connect, retry } from "../../lib/deploy-chain.ts";
import type { JournalRecord } from "../../lib/deploy-journal.ts";
import { sha256Hex } from "../../lib/deploy-plan.ts";
import { devKey } from "../../lib/position-fork.ts";
import { readSealCreation } from "../../lib/seal-artifacts.ts";

const directory = ".local/sepolia-fork-rc2";
const read = (name: string) =>
  JSON.parse(readFileSync(join(directory, name), "utf8"));
const main: JournalRecord = read("run/deployment-journal.json");
const rfq: JournalRecord = read("run/rfq-calldata/deployment-journal.json");
const receipts = read("run/deployment-receipts.json");
const wallet = new Wallet(devKey(0));
const signer = wallet.address.toLowerCase();
const chain = 11155111;
const fork = /^fork:(\d+):(0x[0-9a-f]{64})$/i.exec(main.target ?? "");
assert.ok(fork, "Run just test-sepolia-fork --rc2 first");
for (const journal of [main, rfq]) {
  assert.equal(journal.chainId, chain);
  assert.equal(journal.deployer, wallet.address);
  assert.equal(journal.target, main.target);
  assert.ok(journal.completedAt);
}
const steps = [...main.steps, ...rfq.steps];
assert.equal(steps.length, 51);
assert.equal(receipts.transactions.length, steps.length);
assert.equal(receipts.contracts.length, 28);
assert.equal(
  new Set(
    receipts.contracts.map((c: { address: string }) => c.address.toLowerCase()),
  ).size,
  28,
);
assert.equal(Object.keys(pins).length, 18);
const height = Number(fork[1]);
const forkHash = fork[2];
const version = execFileSync("evm", ["--version"], { encoding: "utf8" }).trim();

// Anvil 1.5.1 stores the original code plus analysis padding and the slots
// read from the upstream fork. Local deployments are absent from this cache.
type State = Record<
  string,
  {
    balance: string;
    nonce: string;
    code: string;
    storage?: Record<string, string>;
  }
>;
type Account = {
  balance: string;
  nonce: number;
  code_hash: string;
  code?: {
    LegacyAnalyzed?: { bytecode: string; original_len: number };
    Eip7702?: { raw: string };
  };
};
const cache = read(
  `anvil-home/.foundry/cache/rpc/sepolia/${height}/storage.json`,
);
assert.equal(Number(cache.meta.block_env.number), height);
const word = (v: string) => "0x" + BigInt(v).toString(16).padStart(64, "0");
let alloc: State = {};
for (const [addr, account] of Object.entries<Account>(cache.accounts)) {
  const b = account.code?.LegacyAnalyzed;
  const code = b
    ? b.bytecode.slice(0, 2 + 2 * b.original_len)
    : (account.code?.Eip7702?.raw ?? "0x");
  assert.equal(keccak256(code), account.code_hash, addr);
  const slots: Record<string, string> = cache.storage[addr] ?? {};
  const storage = Object.fromEntries(
    Object.entries(slots).map(([key, value]) => [word(key), word(value)]),
  );
  if (account.nonce || account.balance !== "0x0" || code !== "0x")
    alloc[addr] = {
      balance: account.balance,
      nonce: toQuantity(account.nonce),
      code,
      storage,
    };
}
const start = steps[0].nonce;
assert.ok(start !== undefined);
assert.equal(Number(alloc[signer]?.nonce ?? 0), start);
alloc[signer] = {
  balance: toQuantity(parseEther("1000")),
  nonce: toQuantity(start),
  code: "0x",
};

// These contracts also run on blocks with no application calls to them.
// Use empty queues and a fixed base fee for the isolated measurement.
// Beacon roots, block hashes, withdrawal and consolidation requests,
// builder deposits and builder exits, in that order.
const systems = [
  "0x000f3df6d732807ef1319fb7b8bb8522d0beac02",
  "0x0000f90827f1c53a10cb7a02335b175320002935",
  "0x00000961ef480eb55e80d19ad83579a64c007002",
  "0x0000bbddc7ce488642fb579f8b00f3a590007251",
  "0x0000bff46984e3725691fa540a8c7589300d8282",
  "0x000064d678505ad48f8ccb093bc65613800e8282",
];
async function readAnchor() {
  const source = connect(
    process.env.SEAL_SEPOLIA_RPC_URL ??
      process.env.ETHEREUM_SEPOLIA_RPC ??
      publicNetwork.rpcUrl,
    chain,
  );
  try {
    assert.equal(
      Number(await retry(() => source.send("eth_chainId", []))),
      chain,
    );
    const block = await retry(() =>
      source.send("eth_getBlockByNumber", [toQuantity(height), false]),
    );
    assert.equal(block.hash, forkHash);
    assert.ok(
      block.blockAccessListHash && block.slotNumber,
      "Expected Amsterdam",
    );
    for (const addr of systems) {
      const code = await retry(() => source.getCode(addr, height));
      assert.notEqual(code, "0x", addr);
      alloc[addr] = { code, nonce: "0x1", balance: "0x0" };
    }
    return block;
  } finally {
    source.destroy();
  }
}
const block = await readAnchor();

function apply(raw: string, index: number) {
  const env = {
    currentCoinbase: block.miner,
    currentBaseFee: block.baseFeePerGas,
    currentGasLimit: block.gasLimit,
    currentNumber: toQuantity(height + index + 1),
    currentTimestamp: toQuantity(Number(block.timestamp) + 12 * (index + 1)),
    currentRandom: block.mixHash,
    withdrawals: [],
    currentExcessBlobGas: block.excessBlobGas,
    parentBeaconBlockRoot: block.parentBeaconBlockRoot,
    slotNumber: toQuantity(Number(block.slotNumber) + index + 1),
  };
  const output = execFileSync(
    "evm",
    [
      "t8n",
      "--state.fork",
      "Amsterdam",
      "--state.chainid",
      String(chain),
      "--input.alloc",
      "stdin",
      "--input.env",
      "stdin",
      "--input.txs",
      "stdin",
      "--output.alloc",
      "stdout",
      "--output.result",
      "stdout",
      "--output.body",
      "",
    ],
    {
      input: JSON.stringify({ env, alloc, txsRlp: encodeRlp([raw]) }),
      encoding: "utf8",
      stdio: "pipe",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const { result, alloc: next } = JSON.parse(output);
  const label = steps[index].step;
  assert.ok(result.blockAccessListHash || result.blockAccessList, label);
  assert.equal(result.rejected?.length ?? 0, 0, label);
  assert.equal(result.receipts.length, 1, label);
  const [receipt] = result.receipts;
  assert.equal(receipt.transactionHash, keccak256(raw), label);
  assert.equal(Number(receipt.status), 1, label);
  if (steps[index].kind === "deploy")
    assert.equal(
      receipt.contractAddress.toLowerCase(),
      steps[index].address?.toLowerCase(),
      label,
    );
  return { next, gas: Number(receipt.gasUsed) };
}

const measured = [];
const remaining = new Set(Object.keys(pins));
for (const [i, step] of steps.entries()) {
  const name = step.step;
  assert.ok(step.status === "confirmed" && step.raw, name);
  assert.equal(receipts.transactions[i].step, name);
  assert.equal(receipts.transactions[i].hash, step.hash, name);
  const tx = Transaction.from(step.raw);
  assert.equal(tx.hash, step.hash, name);
  assert.equal(tx.from, wallet.address, name);
  assert.equal(tx.chainId, BigInt(chain));
  assert.equal(tx.type, 2);
  assert.equal(tx.nonce, start + i);
  assert.equal(tx.to === null, step.kind === "deploy");
  let limit = Number(tx.gasLimit);
  let raw = step.raw;
  const pinned = Object.hasOwn(pins, name);
  if (pinned) {
    assert.equal(step.kind, "deploy", name);
    assert.ok(remaining.delete(name), name);
    const pin = pins[name as keyof typeof pins];
    const { bytecode } = await readSealCreation(process.cwd(), name);
    assert.equal(sha256Hex(bytecode.object), pin.creationSha256, name);
    assert.ok(tx.data.startsWith(bytecode.object), name);
    assert.equal(limit, pin.gasLimit, name);
    assert.ok(limit < Number(block.gasLimit) / 2, name);
  } else {
    // Prague estimates cannot price Amsterdam storage. Measure from the same
    // pre-state at the script's ceiling, then rerun with the 25% allowance.
    const ceiling = tx.to ? 500_000 : 16_777_216;
    const sign = (gasLimit: number) =>
      wallet.signTransaction({
        type: 2,
        chainId: tx.chainId,
        to: tx.to,
        value: tx.value,
        data: tx.data,
        nonce: tx.nonce,
        maxFeePerGas: tx.maxFeePerGas,
        maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
        accessList: tx.accessList,
        gasLimit,
      });
    limit = Math.floor((apply(await sign(ceiling), i).gas * 125) / 100);
    assert.ok(limit <= ceiling, name);
    raw = await sign(limit);
  }
  const { next, gas } = apply(raw, i);
  assert.ok(gas > 0 && gas <= limit, name);
  alloc = next;
  measured.push({ name, pinned, gas, limit });
}
assert.equal(remaining.size, 0);
for (const contract of receipts.contracts) {
  const code = alloc[contract.address.toLowerCase()]?.code;
  assert.ok(code && code !== "0x", contract.name);
  assert.equal(keccak256(code), contract.codeHash, contract.name);
}
process.stdout.write(
  JSON.stringify(
    {
      version,
      height,
      hash: block.hash,
      runtimes: receipts.contracts.length,
      measured,
    },
    null,
    2,
  ) + "\n",
);
