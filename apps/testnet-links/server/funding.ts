import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { fileURLToPath } from "node:url";
import {
  JsonRpcProvider,
  Transaction,
  Wallet,
  Contract,
  ZeroAddress,
  formatUnits,
  formatEther,
  keccak256,
  parseUnits,
  type TransactionRequest,
} from "ethers";
import {
  ERC20,
  SEAL_POOL,
  positionId,
  createRootPhrase,
  isFinalInFlight,
  nodeProve,
  PAYMENT_FORMAT,
  PositionWallet,
  STACK,
  type PoolPosition,
  type PositionWalletState,
  type PositionPaymentFile,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import testnet from "../../../config/sepolia/testnet-config.json" with { type: "json" };
import { isAsset, type Asset } from "../work.ts";
import { Problem, publish, type Ticket } from "./inventory.ts";

export const sepolia = 11155111;
export const directory = fileURLToPath(
  new URL("../../../.local/testnet-links", import.meta.url),
);
export const configured = testnet.sealPool;
export const rpcUrl = process.env.SEPOLIA_RPC ?? testnet.rpcUrl;
const decimals = 6;
const approvalGas = 300_000n;
const units = (offer: Offer) => parseUnits(offer.amount, decimals);
const format = (value: bigint) => formatUnits(value, decimals);

const hour = 3600_000;
// Sepolia bills state creation differently from Ethereum. Budget for
// the operator's own transactions independently of the relayer's fees.
const transferGas = 9_000_000n;
const depositGas = 3_000_000n;

export interface Offer {
  asset: Asset;
  token: string;
  position: string;
  amount: string;
  count: number;
  expires: number;
  maxFee: string;
}
interface Pending {
  commitment: string;
  file: PositionPaymentFile;
}
interface Book {
  signer: string;
  words: string;
  pool: string;
  id: string;
  offer?: Offer;
  state?: PositionWalletState;
  pending?: Pending;
  funded: PositionPaymentFile[];
  deposited?: boolean;
  signed?: string;
  launched?: boolean;
}

// Commit each change before broadcasting. The same directory is needed
// for resumption and for recovering unclaimed test notes later.
function write(dir: string, book: Book) {
  const file = join(dir, "account");
  const fd = openSync(file + ".next", "w", 0o600);
  try {
    writeFileSync(fd, serialize(book));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(file + ".next", file);
  const parent = openSync(dir, "r");
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

function read(dir: string, pool: string): Book {
  const path = join(dir, "account");
  if (!existsSync(path)) throw new Error("Missing campaign account");
  const book = deserialize(readFileSync(path)) as Book;
  if (book.pool !== pool) throw new Error("Campaign belongs to another pool");
  return book;
}

// Hold this lock in the proving process. An operator restart must not run
// two funders, even when the original child is still confirming a payment.
// SQLite drops the lock on process exit, including interrupted runs.
export function lockCampaign(dir: string) {
  const lock = new DatabaseSync(join(dir, "funding.sqlite"));
  try {
    lock.exec("BEGIN IMMEDIATE");
    return () => lock.close();
  } catch {
    lock.close();
    throw new Problem(409, "A funding process is already running.");
  }
}

export function account(dir: string, pool: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "account");
  if (!existsSync(file)) {
    const release = lockCampaign(dir);
    try {
      if (existsSync(join(dir, "inventory.sqlite")))
        throw new Error("Use an empty campaign directory");
      if (!existsSync(file))
        write(dir, {
          signer: Wallet.createRandom().privateKey,
          words: createRootPhrase(),
          pool,
          id: randomBytes(16).toString("hex"),
          funded: [],
        });
    } finally {
      release();
    }
  }
  return status(dir, pool);
}

export function status(dir: string, pool: string) {
  const book = read(dir, pool);
  return {
    address: new Wallet(book.signer).address,
    pool,
    offer: book.offer,
    prepared: book.funded.length,
    awaiting: !!book.signed,
    complete: !!book.launched,
  };
}

export function assetPosition(deployment: Deployment, asset: unknown) {
  if (!isAsset(asset)) throw new Problem(400, "Choose Sepolia USDC or USDT.");
  const found = deployment.positions.filter(
    (p) => p.symbol === asset && p.mode === "idle",
  );
  const p = found[0];
  if (
    found.length !== 1 ||
    p.decimals !== decimals ||
    p.token === ZeroAddress ||
    p.id !== positionId(p.token, "idle")
  )
    throw new Problem(409, "No matching idle token in this deployment.");
  return { asset, token: p.token, position: p.id };
}

export function terms(
  selection: ReturnType<typeof assetPosition>,
  count: unknown,
  amount: unknown,
  hours: unknown,
  maxFee: bigint,
  now = Date.now(),
): Offer {
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 50 ||
    typeof amount !== "string" ||
    !/^(0|[1-9]\d{0,8})(?:\.\d{1,6})?$/.test(amount) ||
    parseUnits(amount, decimals) <= 0n ||
    typeof hours !== "number" ||
    !Number.isInteger(hours) ||
    hours < 2 ||
    hours > 144 ||
    maxFee <= 0n
  )
    throw new Problem(
      400,
      "Choose 1–50 links, a positive token amount with up to six decimals, and 2–144 hours.",
    );
  return {
    ...selection,
    count,
    amount: format(parseUnits(amount, decimals)),
    expires: Math.floor((now + hours * hour) / 1000) * 1000,
    maxFee: maxFee.toString(),
  };
}

export async function quote(
  rpc: JsonRpcProvider,
  dir: string,
  deployment: Deployment,
  options: Record<string, unknown>,
) {
  const { pool } = deployment;
  const book = read(dir, pool);
  const selected = assetPosition(deployment, options.asset);
  if (book.offer && book.offer.position !== selected.position)
    throw new Problem(409, "Use the token selected when the campaign started.");
  const owner = new Wallet(book.signer).address;
  const token = new Contract(selected.token, ERC20, rpc);
  const [gasBalance, balance, allowance, fees] = await Promise.all([
    rpc.getBalance(owner),
    token.balanceOf(owner) as Promise<bigint>,
    token.allowance(owner, pool) as Promise<bigint>,
    rpc.getFeeData(),
  ]);
  if (!fees.maxFeePerGas)
    throw new Problem(503, "No fee estimate is available.");
  const offer = book.offer
    ? { ...book.offer, maxFee: fees.maxFeePerGas.toString() }
    : terms(
        selected,
        options.count,
        options.amount,
        options.hours,
        fees.maxFeePerGas,
      );
  const prior = book.signed ? Transaction.from(book.signed) : undefined;
  const mined =
    prior?.hash && (await rpc.getTransactionReceipt(prior.hash))?.status === 1;
  const remaining = BigInt(
    offer.count - book.funded.length - (mined && book.pending ? 1 : 0),
  );
  const total = units(offer) * BigInt(offer.count);
  const deposit =
    book.deposited || (mined && prior?.to?.toLowerCase() === pool.toLowerCase())
      ? 0n
      : total;
  const approvals = allowance >= deposit ? 0n : allowance === 0n ? 1n : 2n;
  const cap = prior?.maxFeePerGas;
  const fee =
    cap && !mined && cap > fees.maxFeePerGas ? cap : fees.maxFeePerGas;
  offer.maxFee = fee.toString();
  const budget =
    (approvalGas * approvals +
      transferGas * remaining +
      (deposit > 0n ? depositGas : 0n)) *
    fee;
  return {
    offer,
    balance: format(balance),
    total: format(total),
    gasBalance: formatEther(gasBalance),
    budget: formatEther(budget),
    required: format(deposit),
    canFund: budget <= gasBalance && deposit <= balance,
  };
}

type Prover = StarkHelpers & Parameters<typeof nodeProve>[0];
export async function loadProver(): Promise<Prover> {
  const url = new URL(
    "../../../releases/prover/seal-wasm/pkg/",
    import.meta.url,
  );
  const prover = await import(new URL("seal_wasm.js", url).href);
  prover.initSync({ module: readFileSync(new URL("seal_wasm_bg.wasm", url)) });
  return prover;
}

export interface Deployment {
  chainId: number;
  pool: string;
  deploymentBlock: number;
  positions: PoolPosition[];
  codeHashes: Record<string, string>;
}
export async function checkNetwork(
  rpc: JsonRpcProvider,
  deployment: Deployment,
) {
  if (
    deployment.chainId !== sepolia ||
    BigInt(await rpc.send("eth_chainId", [])) !== BigInt(sepolia)
  )
    throw new Problem(409, "Connect to Sepolia.");
  const code = await rpc.getCode(deployment.pool);
  const hash = deployment.codeHashes[deployment.pool];
  if (!hash || code === "0x" || keccak256(code) !== hash)
    throw new Problem(409, "The pool does not match the Sepolia deployment.");
}
function transactionKind(
  book: Book,
  offer: Offer,
  to: string | undefined,
  data: string,
  value: bigint,
) {
  if (value !== 0n) throw new Error("Only ERC-20 campaigns are supported");
  const total = units(offer) * BigInt(offer.count);
  if (to?.toLowerCase() === offer.token.toLowerCase() && !book.deposited) {
    const [spender, amount] = ERC20.decodeFunctionData("approve", data);
    if (
      spender.toLowerCase() === book.pool.toLowerCase() &&
      (amount === total || amount === 0n)
    )
      return "approval";
  }
  if (to?.toLowerCase() === book.pool.toLowerCase()) {
    if (!book.deposited) {
      const [token, amount, , mode] = SEAL_POOL.decodeFunctionData(
        "deposit",
        data,
      );
      if (
        token.toLowerCase() === offer.token.toLowerCase() &&
        amount === total &&
        mode === 0n
      )
        return "deposit";
    } else if (
      book.pending &&
      data.startsWith(SEAL_POOL.getFunction("transact")!.selector)
    )
      return "transfer";
  }
  throw new Error("Unexpected funding transaction");
}

// The signer only pays for the agreed deposit and transfers from the SDK.
// The browser never receives signing material, account state or bearer links.
function signerFor(
  dir: string,
  book: Book,
  rpc: JsonRpcProvider,
  offer: Offer,
) {
  const max = BigInt(offer.maxFee);
  return new (class extends Wallet {
    override async sendTransaction(call: TransactionRequest) {
      const value = BigInt(call.value?.toString() ?? 0);
      const kind = transactionKind(
        book,
        offer,
        call.to?.toString(),
        call.data ?? "0x",
        value,
      );
      const cap =
        kind === "approval"
          ? approvalGas
          : kind === "deposit"
            ? depositGas
            : transferGas;
      const estimate = await this.estimateGas(call);
      const gas = call.gasLimit
        ? BigInt(call.gasLimit.toString())
        : (estimate * 110n + 99n) / 100n;
      const tip = (await rpc.getFeeData()).maxPriorityFeePerGas ?? 0n;
      if (book.signed || estimate > cap || tip > max)
        throw new Error("Unexpected transaction or fee above quote");
      const tx = await this.populateTransaction({
        ...call,
        chainId: sepolia,
        gasLimit: gas > cap ? cap : gas,
        maxFeePerGas: max,
        maxPriorityFeePerGas: tip,
      });
      book.signed = await this.signTransaction(tx);
      write(dir, book);
      const sent = await rpc.broadcastTransaction(book.signed);
      // The SDK may issue two approvals before depositing. Journal each
      // transaction until its receipt is available, including allowance resets.
      if (kind === "approval") {
        const receipt = await sent.wait(1, 120_000);
        if (receipt?.status !== 1)
          throw new Error("Waiting for token approval");
        book.signed = undefined;
        write(dir, book);
      }
      return sent;
    }
  })(book.signer, rpc);
}

// If the process stopped at any point between signing and saving the result,
// look up that exact transaction and reuse its nonce and bytes on retry.
async function reconcile(
  dir: string,
  book: Book,
  rpc: JsonRpcProvider,
  offer: Offer,
) {
  if (!book.signed) return;
  const tx = Transaction.from(book.signed);
  const hash = tx.hash;
  if (
    !hash ||
    tx.chainId !== BigInt(sepolia) ||
    tx.from !== new Wallet(book.signer).address
  )
    throw new Error("Unexpected funding transaction");
  const kind = transactionKind(
    book,
    offer,
    tx.to ?? undefined,
    tx.data,
    tx.value,
  );
  let receipt = await rpc.getTransactionReceipt(hash);
  if (!receipt) {
    if ((tx.maxFeePerGas ?? 0n) > BigInt(offer.maxFee))
      throw new Error("Review fees again");
    if (!(await rpc.getTransaction(hash)))
      await rpc.broadcastTransaction(book.signed);
    receipt = await rpc.waitForTransaction(hash, 1, 120_000);
  }
  if (!receipt) throw new Error("Awaiting confirmation");
  if (receipt.status !== 1) {
    book.signed = undefined;
    write(dir, book);
    throw new Error("Transaction reverted");
  }
  if (kind !== "transfer") {
    if (kind === "deposit") book.deposited = true;
    book.signed = undefined;
    write(dir, book);
  }
}

function capture(book: Book, state: PositionWalletState, offer: Offer) {
  for (const record of state.inFlight) {
    const p = record.request?.proof;
    if (
      record.released ||
      record.operation !== "transfer" ||
      !p ||
      !("linkNote" in p) ||
      !p.linkNote
    )
      continue;
    const cm = p.cm[0].toLowerCase();
    if (
      book.funded.some((f) => f.commitment === cm) ||
      isFinalInFlight(record.state)
    )
      continue;
    const { sk, recipientPk, refundPk, rho } = p.linkNote;
    if (!sk || !recipientPk || !refundPk || !rho)
      throw new Error("Incomplete link");
    book.pending = {
      commitment: cm,
      file: {
        format: PAYMENT_FORMAT,
        stack: STACK,
        kind: "link",
        chainId: sepolia,
        pool: book.pool,
        position: offer.position,
        shares: units(offer).toString(),
        commitment: cm,
        pending: { recipientPk, refundPk, rho },
        linkSk: sk,
      },
    };
  }
}

// Encode and decode with the exact wallet codec, including its version byte.
async function tickets(
  files: PositionPaymentFile[],
  offer: Offer,
  pool: string,
) {
  const codec = await import(
    new URL("../dist/codec/links.mjs", import.meta.url).href
  );
  const out: Ticket[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const code = codec.encodePaymentLink(file, offer.expires);
    const linked = codec.readPaymentLinkHash("#claim=" + code);
    const f: PositionPaymentFile = linked.file;
    const id = f.commitment.toLowerCase();
    if (
      linked.expiresAt !== offer.expires ||
      f.chainId !== sepolia ||
      f.kind !== "link" ||
      f.position !== offer.position ||
      f.shares !== units(offer).toString() ||
      f.pool.toLowerCase() !== pool.toLowerCase() ||
      !f.linkSk ||
      !f.pending ||
      id !== file.commitment.toLowerCase() ||
      seen.has(id)
    )
      throw new Error("Unexpected payment");
    seen.add(id);
    out.push({ commitment: id, code });
  }
  return out;
}

export async function fund(
  dir: string,
  rpc: JsonRpcProvider,
  deployment: Deployment,
  offer: Offer,
) {
  const release = lockCampaign(dir);
  try {
    await prepare(dir, rpc, deployment, offer);
  } finally {
    release();
  }
}

async function prepare(
  dir: string,
  rpc: JsonRpcProvider,
  deployment: Deployment,
  offer: Offer,
) {
  await checkNetwork(rpc, deployment);
  const book = read(dir, deployment.pool);
  if (book.launched) return;
  const { position, token } = assetPosition(deployment, offer.asset);
  if (position !== offer.position || token !== offer.token)
    throw new Error("Token listing changed");
  if (
    book.offer &&
    (book.offer.position !== offer.position ||
      book.offer.amount !== offer.amount ||
      book.offer.count !== offer.count ||
      book.offer.expires !== offer.expires)
  )
    throw new Error("Campaign terms changed");
  book.offer = offer;
  write(dir, book);
  const signer = signerFor(dir, book, rpc, offer);
  const prover = await loadProver();
  const wallet = new PositionWallet({
    chainId: BigInt(sepolia),
    pool: deployment.pool,
    deploymentBlock: deployment.deploymentBlock,
    positions: deployment.positions,
    rpc,
    words: book.words,
    state: book.state,
    helpers: prover,
    prove: nodeProve(prover),
    save: async (state) => {
      capture(book, state, offer);
      book.state = state;
      write(dir, book);
    },
  });
  function checkTime() {
    if (Date.now() + hour >= offer.expires)
      throw new Error("Insufficient time to claim");
  }
  const shares = units(offer);
  checkTime();
  await reconcile(dir, book, rpc, offer);
  if (!book.deposited) {
    await wallet.deposit(
      signer,
      position,
      shares * BigInt(offer.count),
      shares * BigInt(offer.count),
    );
    book.deposited = true;
    book.signed = undefined;
    write(dir, book);
  }

  function confirmed(
    file: PositionPaymentFile,
    view: Awaited<ReturnType<typeof wallet.sync>>,
  ) {
    const index = view.indexOf(file.commitment);
    if (index === undefined || !file.pending || !file.linkSk)
      throw new Error("Waiting for a confirmed transfer");
    const { recipientPk, refundPk, rho } = file.pending;
    const pre = prover.pendPre(recipientPk, refundPk, rho);
    const cm = prover.noteCommitment(position, shares.toString(), pre);
    const nf = prover.pendingNullifier(
      pre,
      cm,
      index,
      prover.scope(BigInt(sepolia), book.pool),
    );
    if (cm.toLowerCase() !== file.commitment.toLowerCase() || view.isSpent(nf))
      throw new Error("Payment is unavailable");
  }
  while (book.funded.length < offer.count) {
    checkTime();
    if (book.pending) {
      // A crash may have occurred after the pool inserted this commitment but
      // before the SDK returned the payment file. Reconcile it before spending.
      const view = await wallet.sync();
      const cm = book.pending.commitment;
      if (view.indexOf(cm) === undefined) {
        const record = book.state?.inFlight.find((row) =>
          row.commitments.some((c) => c.toLowerCase() === cm),
        );
        if (book.signed)
          throw new Error("Waiting for the confirmed transfer in the pool");
        // No signed bytes means this proof never left the process, or its
        // receipt reverted. It is safe to release its reserved inputs.
        if (record) await wallet.cancelInFlight(record.id);
        book.pending = undefined;
        write(dir, book);
        continue;
      }
    } else {
      const sent = await wallet.transfer(signer, position, shares, "link");
      book.pending = {
        commitment: sent.commitment,
        file: await wallet.exportPayment(sent.commitment),
      };
    }
    confirmed(book.pending.file, await wallet.sync());
    book.signed = undefined;
    book.funded.push(book.pending.file);
    book.pending = undefined;
    write(dir, book);
  }
  checkTime();
  const path = join(dir, "inventory.sqlite");
  if (!existsSync(path)) {
    const view = await wallet.sync();
    for (const file of book.funded) confirmed(file, view);
    publish(
      path,
      {
        id: book.id,
        asset: offer.asset,
        count: offer.count,
        amount: offer.amount,
        expires: offer.expires,
      },
      await tickets(book.funded, offer, book.pool),
    );
  }
  book.launched = true;
  write(dir, book);
}
