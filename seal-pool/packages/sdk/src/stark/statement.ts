/**
 * Account statements (docs/guides/STATEMENTS.md, docs/hash-based/SPEC.md §4.16): a report of one
 * account's own history that its owner chooses to hand to someone (an exchange, an accountant),
 * built from the 24 words and the chain, and checked by anyone with an RPC.
 *
 * The file holds the openings of the account's notes, nothing else of substance. Every row the
 * report prints (deposits and the addresses that funded them, withdrawals and their recipients,
 * payments, swaps, balances) is derived from those notes and the pool's logs, by the builder and
 * again by the verifier, so no row is the owner's claim:
 * - each note opens to the commitment at its leaf (`precommitment` / `pendPre`, `noteCommitment`):
 *   its position and shares are exact, and it pays the account's `pk` (or, for a reclaimable
 *   payment the account sent, names it as the refund key);
 * - each ordinary note's nullifier comes from a key proof: a transact proof (the pool's own
 *   circuit) over the note at its leaf, in a tree that holds only the proof's notes, with the
 *   statement's digest as `memoHash` and `expiry = 0`. The verifier recomputes that tree's root with
 *   the pool's BLAKE3 hasher, so the proof's nullifiers are those notes' nullifiers. Only the
 *   holder of the account's `sk` can make it, so the proofs also sign the statement. The pool can
 *   never settle one: its expiry has passed and its root is not a pool root;
 * - a pending note's nullifier needs no key: `pendingNullifier(pendPre, cm, leaf, scope)`.
 * The nullifiers say which listed notes are spent, and by which transaction. A statement can't
 * prove that no notes were left out.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  AbiCoder,
  Contract,
  Interface,
  ZeroAddress,
  ZeroHash,
  getAddress,
  id as eventTopic,
  zeroPadValue,
  type Log,
  type Provider,
  type TransactionReceipt,
} from "ethers";
import { SEAL_POOL_ABI } from "./abi.js";
import { decodeSealAddress } from "./address.js";
import { PoolHistory, PoolView, type PoolEvent } from "./history.js";
import { logPages } from "./logPages.js";
import { positionHex, positionOf, type PoolPosition } from "./position.js";
import { pvDigest } from "./rfq.js";
import type {
  NoteFile,
  StarkHelpers,
  TransactResult,
  TransactWitness,
} from "./types.js";
import type { HeldNote, PositionWallet } from "./wallet.js";

// ---------------------------------------------------------------------------------------------
// Format

export const STATEMENT_FORMAT = "seal.statement";
/** Version 3 uses the BLAKE3 note and statement encoding. Every other version is refused. */
export const STATEMENT_VERSION = 3;
/** Limits that keep a hostile file from exhausting the verifier. */
export const STATEMENT_LIMITS = Object.freeze({
  bytes: 8 * 1024 * 1024,
  notes: 2000,
  text: 200,
  addresses: 2000,
  /** A key proof's leaf index: the prover builds a tree over every leaf below it. */
  leaf: 2 ** 31,
});
/** Where the sanctions screening list comes from (the app's deposit screening). */
export const STATEMENT_SCREENING_SOURCE = "eth-labels";

export type StatementScope =
  | { kind: "all" }
  /** Unix seconds, inclusive. */
  | { kind: "range"; from: number; to: number };

/** An ordinary note of the account's key, opened. */
export interface StatementOrdinaryNote {
  kind: "note";
  leaf: number;
  position: string;
  shares: string;
  blind: number[];
}
/** A reclaimable payment the account received (`recipientPk = pk`) or sent (`refundPk = pk`). */
export interface StatementPendingNote {
  kind: "pending";
  leaf: number;
  position: string;
  shares: string;
  recipientPk: string;
  refundPk: string;
  rho: number[];
}
export type StatementNote = StatementOrdinaryNote | StatementPendingNote;

/** The deposit screening of every funding address, when the statement was made. */
export interface StatementScreening {
  source: typeof STATEMENT_SCREENING_SOURCE;
  /** The list's revision (a git commit of eth-labels). */
  revision: string;
  /** When the list was read, unix milliseconds. */
  checkedAt: number;
  addresses: { address: string; listed: boolean }[];
}

export interface StatementBody {
  format: typeof STATEMENT_FORMAT;
  version: typeof STATEMENT_VERSION;
  deployment: { chainId: string; pool: string };
  /** The maker's clock, unix seconds. */
  issuedAt: number;
  /** The chain as the statement saw it. */
  asOf: { block: number; hash: string; time: number };
  scope: StatementScope;
  /** Who it is for, and a reference the recipient asked for: bound by the key proofs. */
  audience?: string;
  reference?: string;
  /** The account's key, and its SEAL address (whose key it is). */
  account: { pk: string; address?: string };
  notes: StatementNote[];
  /** Absent from a statement made without a screening list. */
  screening?: StatementScreening;
}

/** A transact proof over one or two of the statement's ordinary notes (by index in `notes`). */
export interface StatementKeyProof {
  notes: number[];
  proof: string;
  publicValues: number[];
}

export interface Statement extends StatementBody {
  proofs: StatementKeyProof[];
}

export class StatementFormatError extends Error {
  override name = "StatementFormatError";
}

/**
 * Canonical JSON (RFC 8785 for the values a statement holds): object keys sorted by UTF-16 code
 * units, no whitespace, integers only, absent keys left out.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new StatementFormatError("Only integers are allowed");
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  throw new StatementFormatError("Unsupported value");
}

const bodyOf = (statement: StatementBody | Statement): StatementBody => {
  const { proofs: _proofs, ...body } = statement as Statement;
  void _proofs;
  return body;
};

/** keccak256 of the canonical JSON of everything but the proofs: each key proof's `memoHash`. */
export function statementDigest(statement: StatementBody | Statement): string {
  return `0x${bytesToHex(keccak_256(utf8ToBytes(canonicalJson(bodyOf(statement)))))}`;
}

export const statementJson = (statement: Statement) =>
  `${JSON.stringify(statement, null, 2)}\n`;

// ---------------------------------------------------------------------------------------------
// Parsing: everything is checked for shape, with unknown keys refused.

const HEX32 = /^0x[0-9a-f]{64}$/;
const P = 2_130_706_433;
function fail(path: string, message: string): never {
  throw new StatementFormatError(`${path}: ${message}`);
}
function object(value: unknown, path: string, keys: string[], optional: string[] = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(path, "expected an object");
  for (const key of Object.keys(value))
    if (!keys.includes(key) && !optional.includes(key)) fail(path, `unknown field ${key}`);
  for (const key of keys) if (!(key in value)) fail(path, `missing ${key}`);
  return value as Record<string, unknown>;
}
function int(value: unknown, path: string, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max)
    fail(path, "expected a non-negative integer");
  return value as number;
}
function hex32(value: unknown, path: string) {
  if (typeof value !== "string" || !HEX32.test(value)) fail(path, "expected 32 bytes of lowercase hex");
  return value;
}
function decimal(value: unknown, path: string) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(value) || BigInt(value) >= 1n << 128n)
    fail(path, "expected a 128-bit decimal string");
  return value;
}
function elements(value: unknown, path: string, n: number) {
  if (!Array.isArray(value) || value.length !== n) fail(path, `expected ${n} field elements`);
  value.forEach((x, i) => int(x, `${path}[${i}]`, P - 1));
  return value as number[];
}
function text(value: unknown, path: string) {
  if (typeof value !== "string" || value.length > STATEMENT_LIMITS.text || /[\u0000-\u001f]/.test(value))
    fail(path, `expected text of at most ${STATEMENT_LIMITS.text} characters`);
  return value;
}
function address(value: unknown, path: string) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) fail(path, "expected an address");
  return getAddress(value);
}
function position(value: unknown, path: string) {
  const id = hex32(value, path);
  try {
    if (positionHex(id) !== id) throw new Error();
  } catch {
    fail(path, "expected a position id");
  }
  return id;
}

/** A statement from its JSON. Refuses another format or version, and anything malformed. */
export function parseStatement(input: unknown): Statement {
  if (typeof input === "string") {
    if (input.length > STATEMENT_LIMITS.bytes) fail("statement", "too large");
    try {
      input = JSON.parse(input);
    } catch {
      fail("statement", "not JSON");
    }
  }
  const s = object(
    input,
    "statement",
    ["format", "version", "deployment", "issuedAt", "asOf", "scope", "account", "notes", "proofs"],
    ["audience", "reference", "screening"],
  );
  if (s.format !== STATEMENT_FORMAT) fail("format", "not a SEAL statement");
  if (s.version !== STATEMENT_VERSION)
    fail("version", `version ${String(s.version)} isn’t supported: this app reads version ${STATEMENT_VERSION}`);
  const d = object(s.deployment, "deployment", ["chainId", "pool"]);
  if (typeof d.chainId !== "string" || !/^[1-9][0-9]{0,19}$/.test(d.chainId)) fail("deployment.chainId", "expected a chain id");
  const pool = address(d.pool, "deployment.pool").toLowerCase();
  if (pool !== d.pool) fail("deployment.pool", "expected lowercase");
  const at = object(s.asOf, "asOf", ["block", "hash", "time"]);
  const scope = object(s.scope, "scope", ["kind"], ["from", "to"]);
  let parsedScope: StatementScope;
  if (scope.kind === "all" && !("from" in scope) && !("to" in scope)) parsedScope = { kind: "all" };
  else if (scope.kind === "range") {
    const from = int(scope.from, "scope.from");
    const to = int(scope.to, "scope.to");
    if (from > to) fail("scope", "from is after to");
    parsedScope = { kind: "range", from, to };
  } else fail("scope", "expected all or range");
  const account = object(s.account, "account", ["pk"], ["address"]);
  const pk = hex32(account.pk, "account.pk");
  if (account.address !== undefined) {
    if (typeof account.address !== "string") fail("account.address", "expected a SEAL address");
    let decoded;
    try {
      decoded = decodeSealAddress(account.address);
    } catch {
      fail("account.address", "expected a SEAL address");
    }
    if (decoded.pk.toLowerCase() !== pk) fail("account.address", "is another account’s");
  }
  if (!Array.isArray(s.notes) || s.notes.length > STATEMENT_LIMITS.notes) fail("notes", "expected a list");
  const leaves = new Set<number>();
  const notes = s.notes.map((n, i): StatementNote => {
    const path = `notes[${i}]`;
    const kind = (n as { kind?: unknown })?.kind;
    const note =
      kind === "note"
        ? object(n, path, ["kind", "leaf", "position", "shares", "blind"])
        : kind === "pending"
          ? object(n, path, ["kind", "leaf", "position", "shares", "recipientPk", "refundPk", "rho"])
          : fail(path, "expected a note or a pending note");
    const leaf = int(note.leaf, `${path}.leaf`, STATEMENT_LIMITS.leaf - 1);
    if (leaves.has(leaf)) fail(path, "lists a leaf twice");
    leaves.add(leaf);
    const common = {
      leaf,
      position: position(note.position, `${path}.position`),
      shares: decimal(note.shares, `${path}.shares`),
    };
    if (kind === "note") return { kind, ...common, blind: elements(note.blind, `${path}.blind`, 7) };
    const recipientPk = hex32(note.recipientPk, `${path}.recipientPk`);
    const refundPk = hex32(note.refundPk, `${path}.refundPk`);
    if (recipientPk !== pk && refundPk !== pk) fail(path, "is not a payment to or from this account");
    return { kind: "pending", ...common, recipientPk, refundPk, rho: elements(note.rho, `${path}.rho`, 7) };
  });
  let screening: StatementScreening | undefined;
  if (s.screening !== undefined) {
    const c = object(s.screening, "screening", ["source", "revision", "checkedAt", "addresses"]);
    if (c.source !== STATEMENT_SCREENING_SOURCE) fail("screening.source", "unknown screening list");
    if (typeof c.revision !== "string" || !/^[0-9a-f]{40}$/.test(c.revision)) fail("screening.revision", "expected a commit");
    if (!Array.isArray(c.addresses) || c.addresses.length > STATEMENT_LIMITS.addresses) fail("screening.addresses", "expected a list");
    screening = {
      source: STATEMENT_SCREENING_SOURCE,
      revision: c.revision,
      checkedAt: int(c.checkedAt, "screening.checkedAt"),
      addresses: c.addresses.map((a, i) => {
        const e = object(a, `screening.addresses[${i}]`, ["address", "listed"]);
        if (typeof e.listed !== "boolean") fail(`screening.addresses[${i}].listed`, "expected a boolean");
        return { address: address(e.address, `screening.addresses[${i}].address`), listed: e.listed };
      }),
    };
  }
  if (!Array.isArray(s.proofs) || s.proofs.length > STATEMENT_LIMITS.notes) fail("proofs", "expected a list");
  const proofs = s.proofs.map((p, i): StatementKeyProof => {
    const e = object(p, `proofs[${i}]`, ["notes", "proof", "publicValues"]);
    if (!Array.isArray(e.notes) || e.notes.length < 1 || e.notes.length > 2) fail(`proofs[${i}].notes`, "expected one or two notes");
    const covered = e.notes.map((k, j) => int(k, `proofs[${i}].notes[${j}]`, notes.length - 1));
    if (typeof e.proof !== "string" || !/^0x([0-9a-f]{2})+$/.test(e.proof) || e.proof.length > STATEMENT_LIMITS.bytes)
      fail(`proofs[${i}].proof`, "expected hex");
    return { notes: covered, proof: e.proof, publicValues: elements(e.publicValues, `proofs[${i}].publicValues`, 124) };
  });
  return {
    format: STATEMENT_FORMAT,
    version: STATEMENT_VERSION,
    deployment: { chainId: d.chainId, pool },
    issuedAt: int(s.issuedAt, "issuedAt"),
    asOf: { block: int(at.block, "asOf.block"), hash: hex32(at.hash, "asOf.hash"), time: int(at.time, "asOf.time") },
    scope: parsedScope,
    ...(s.audience !== undefined ? { audience: text(s.audience, "audience") } : {}),
    ...(s.reference !== undefined ? { reference: text(s.reference, "reference") } : {}),
    account: { pk, ...(account.address !== undefined ? { address: account.address as string } : {}) },
    notes,
    ...(screening ? { screening } : {}),
    proofs,
  };
}

// ---------------------------------------------------------------------------------------------
// The activity a statement shows: derived from its notes and the chain, the same way by the
// builder and the verifier.

/** The adapters whose payouts and deposits make a swap or a conversion. */
export interface StatementContracts {
  intentAdapter?: string;
  rfqAdapter?: string;
  convertAdapter?: string;
  depositAdapter?: string;
  depositAddressFactory?: string;
}

/** An amount: token units (a deposit, a payout), or pool shares (notes inside the pool). */
export interface StatementAmount {
  position: string;
  value: string;
  unit: "tokens" | "shares";
}
export interface StatementFunding {
  address: string;
  /**
   * - `sender`: the transaction's sender called the pool's `deposit`;
   * - `sponsored`: the owner that signed a sponsored deposit (`SponsoredDeposit.owner`);
   * - `deposit-address`: the transfers into a deposit address that was then swept in.
   */
  via: "sender" | "sponsored" | "deposit-address";
  depositAddress?: string;
}
export type StatementRowKind =
  | "deposit"
  | "withdrawal"
  | "swap"
  | "trade"
  | "conversion"
  | "sent"
  | "received"
  | "refund"
  | "internal";
export interface StatementRow {
  kind: StatementRowKind;
  transaction: string;
  block: number;
  time: number;
  /** What left the account. */
  out: StatementAmount[];
  /** What came in. */
  in: StatementAmount[];
  /** Deposits: where the funds came from. */
  funding?: StatementFunding[];
  /** Withdrawals: who was paid, and the public relayer fee taken from the payout. */
  recipient?: string;
  fee?: StatementAmount;
  /** Reclaimable payments this row sent: whether each was claimed, refunded or is still open. */
  reclaimable?: { amount: StatementAmount; status: "open" | "claimed" | "refunded"; transaction?: string }[];
  /** Indices of the statement's notes the row spends or creates. */
  notes: number[];
}
export interface StatementBalance {
  position: string;
  shares: string;
  notes: number[];
}
export interface StatementActivity {
  rows: StatementRow[];
  balances: StatementBalance[];
  /** Every funding address, in order of first appearance. */
  fundingAddresses: string[];
}

/** A listed note with what the chain says about it. */
interface Placed {
  index: number;
  note: StatementNote;
  cm: string;
  nf: string;
  /** Owned by the account: ordinary, or a pending payment it received. */
  owned: boolean;
}

const lower = (s: string) => s.toLowerCase();
const same = (a?: string, b?: string) => !!a && !!b && lower(a) === lower(b);
const ERC20_TRANSFER = eventTopic("Transfer(address,address,uint256)");
const ADAPTER_EVENTS = new Interface([
  "event SponsoredDeposit(address indexed owner, uint256 indexed position, address indexed executor, uint256 amount, uint256 fee, uint256 shares, bytes32 commitment, bytes32 memoHash)",
  "event Swept(address indexed account, address indexed sweeper, uint256 amount, uint256 fee, bytes32 cm)",
]);

/** What the activity needs from the chain beyond the pool's logs. */
export interface StatementChainReads {
  receipt(tx: string): Promise<TransactionReceipt>;
  sender(tx: string): Promise<string>;
  time(block: number): Promise<number>;
  /** The senders of transfers of `token` into `to` through `block`. */
  transfersInto(token: string, to: string, block: number): Promise<string[]>;
}

export function chainReads(provider: Provider, deploymentBlock: number): StatementChainReads {
  const receipts = new Map<string, Promise<TransactionReceipt>>();
  const times = new Map<number, Promise<number>>();
  return {
    receipt(tx) {
      let r = receipts.get(tx);
      if (!r) {
        r = provider.getTransactionReceipt(tx).then((x) => {
          if (!x) throw new Error(`The RPC doesn’t have transaction ${tx}`);
          return x;
        });
        receipts.set(tx, r);
      }
      return r;
    },
    async sender(tx) {
      const t = await provider.getTransaction(tx);
      if (!t) throw new Error(`The RPC doesn’t have transaction ${tx}`);
      return getAddress(t.from);
    },
    time(block) {
      let t = times.get(block);
      if (!t) {
        t = provider.getBlock(block).then((b) => {
          if (!b) throw new Error(`The RPC doesn’t have block ${block}`);
          return b.timestamp;
        });
        times.set(block, t);
      }
      return t;
    },
    async transfersInto(token, to, block) {
      const out: string[] = [];
      const filter = {
        address: token,
        topics: [ERC20_TRANSFER, null, zeroPadValue(to, 32)],
      };
      for await (const logs of logPages(provider, filter, deploymentBlock, block)) {
        for (const log of logs) out.push(getAddress(`0x${log.topics[1].slice(26)}`));
      }
      return out;
    },
  };
}

const add = (into: Map<string, bigint>, position: string, value: bigint) =>
  into.set(position, (into.get(position) ?? 0n) + value);
const amounts = (by: Map<string, bigint>, unit: StatementAmount["unit"]): StatementAmount[] =>
  [...by].filter(([, v]) => v > 0n).map(([position, v]) => ({ position, value: v.toString(), unit }));

/**
 * The rows, balances and funding addresses of `notes` (with their commitments and nullifiers) in
 * `view`, the pool's logs through the statement block.
 */
export async function statementActivity(
  placed: Placed[],
  view: PoolView,
  chain: StatementChainReads,
  contracts: StatementContracts,
): Promise<StatementActivity> {
  const byLeaf = new Map(placed.map((p) => [p.note.leaf, p]));
  const byNf = new Map(placed.map((p) => [p.nf, p]));
  const spentBy = new Map<string, { tx: string; event: PoolEvent; owned: boolean }>();
  // Group the account's events by transaction, in log order.
  interface Tx {
    tx: string;
    block: number;
    deposits: { log: Extract<PoolEvent, { event: "Deposit" }>; p: Placed }[];
    actions: { log: Extract<PoolEvent, { event: "Transact" | "Consolidate" }>; spends: Placed[]; outputs: Placed[]; payout?: Extract<PoolEvent, { event: "Payout" }> }[];
    received: Placed[];
  }
  const txs = new Map<string, Tx>();
  const txOf = (log: PoolEvent) => {
    let t = txs.get(log.tx);
    if (!t) txs.set(log.tx, (t = { tx: log.tx, block: log.block, deposits: [], actions: [], received: [] }));
    return t;
  };
  let last: Tx["actions"][number] | undefined;
  for (const log of view.logs) {
    if (log.event === "Payout") {
      if (last && last.log.tx === log.tx && !last.payout) last.payout = log;
      continue;
    }
    if (log.event === "Deposit") {
      last = undefined;
      const p = byLeaf.get(log.leaf);
      if (p) txOf(log).deposits.push({ log, p });
      continue;
    }
    if (log.event !== "Transact" && log.event !== "Consolidate") continue;
    const created =
      log.event === "Transact" ? log.cm.map((_, k) => log.firstIndex + k) : [log.leaf];
    const spends = log.nf.map((nf) => byNf.get(nf)).filter((p): p is Placed => !!p);
    const outputs = created.map((leaf) => byLeaf.get(leaf)).filter((p): p is Placed => !!p);
    // The account acted when it spent a note of its own, or took back a payment it sent (the
    // refund's outputs are its own notes); a sent payment spent otherwise was claimed.
    const own =
      spends.some((p) => p.owned) ||
      (spends.length > 0 && outputs.some((p) => p.owned));
    for (const p of spends) spentBy.set(p.nf, { tx: log.tx, event: log, owned: own });
    if (own) {
      last = { log, spends, outputs };
      txOf(log).actions.push(last);
    } else {
      last = undefined;
      for (const p of outputs) if (p.owned) txOf(log).received.push(p);
    }
  }
  const sentPending = (p: Placed) => !p.owned;
  const rows: StatementRow[] = [];
  const funding: string[] = [];
  for (const t of txs.values()) {
    const out = new Map<string, bigint>();
    const into = new Map<string, bigint>();
    const notes = new Set<number>();
    let payout: Extract<PoolEvent, { event: "Payout" }> | undefined;
    const reclaimable: NonNullable<StatementRow["reclaimable"]> = [];
    let refund = false;
    for (const a of t.actions) {
      // Shares in minus the account's own outputs: what left it privately (payments, a private
      // relayer fee, an RFQ leg) or publicly (`publicOut`).
      const pos = new Map<string, bigint>();
      for (const p of a.spends) {
        notes.add(p.index);
        add(pos, p.note.position, BigInt(p.note.shares));
        // A payment the account sent, taken back: it comes in again.
        if (sentPending(p)) {
          refund = true;
          add(into, p.note.position, BigInt(p.note.shares));
        }
      }
      for (const p of a.outputs) {
        notes.add(p.index);
        if (sentPending(p)) {
          const s = spentBy.get(p.nf);
          reclaimable.push({
            amount: { position: p.note.position, value: p.note.shares, unit: "shares" },
            status: !s ? "open" : s.owned ? "refunded" : "claimed",
            ...(s ? { transaction: s.tx } : {}),
          });
        } else add(pos, p.note.position, -BigInt(p.note.shares));
      }
      if (a.payout) {
        payout = a.payout;
        add(pos, positionHex(a.payout.positionId), -BigInt(a.payout.shares));
      }
      for (const [position, v] of pos) if (v > 0n) add(out, position, v);
    }
    for (const p of t.received) {
      notes.add(p.index);
      add(into, p.note.position, BigInt(p.note.shares));
    }
    const depositIn = new Map<string, bigint>();
    const sources: StatementFunding[] = [];
    let viaAdapter: "swap" | "conversion" | undefined;
    for (const { log, p } of t.deposits) {
      notes.add(p.index);
      add(depositIn, positionHex(log.positionId), BigInt(log.amount));
      const receipt = await chain.receipt(log.tx);
      const from = (a?: string) => receipt.logs.filter((l) => same(l.address, a));
      if (from(contracts.intentAdapter).length) {
        viaAdapter = "swap";
        continue;
      }
      if (from(contracts.convertAdapter).length) {
        viaAdapter = "conversion";
        continue;
      }
      const sponsored = from(contracts.depositAdapter)
        .map((l) => safeParse(l))
        .find((e) => e?.name === "SponsoredDeposit" && same(e.args.commitment, p.cm));
      const swept = from(contracts.depositAddressFactory)
        .map((l) => safeParse(l))
        .find((e) => e?.name === "Swept" && same(e.args.cm, p.cm));
      if (sponsored) sources.push({ address: getAddress(sponsored.args.owner), via: "sponsored" });
      else if (swept) {
        const account = getAddress(swept.args.account);
        const token = positionOf(log.positionId).token;
        const senders = token === ZeroAddress ? [] : await chain.transfersInto(token, account, log.block);
        for (const address of new Set(senders))
          sources.push({ address, via: "deposit-address", depositAddress: account });
        if (!senders.length) sources.push({ address: account, via: "deposit-address", depositAddress: account });
      } else sources.push({ address: await chain.sender(log.tx), via: "sender" });
    }
    let kind: StatementRowKind;
    let rowOut: StatementAmount[] = amounts(out, "shares");
    let rowIn: StatementAmount[] = [...amounts(depositIn, "tokens"), ...amounts(into, "shares")];
    let recipient: string | undefined;
    let fee: StatementAmount | undefined;
    if (payout) {
      const pos = positionHex(payout.positionId);
      const paid: StatementAmount = { position: pos, value: payout.assets, unit: "tokens" };
      // The payout leaves as tokens; what else left (a private relayer fee) stays in shares.
      rowOut = [paid, ...rowOut];
      if (same(payout.recipient, contracts.intentAdapter)) kind = "swap";
      else if (same(payout.recipient, contracts.convertAdapter)) kind = "conversion";
      else {
        kind = "withdrawal";
        recipient = getAddress(payout.recipient);
        if (BigInt(payout.fee) > 0n) fee = { position: pos, value: payout.fee, unit: "tokens" };
      }
    } else if (viaAdapter) kind = viaAdapter;
    else if (t.deposits.length) kind = "deposit";
    else if (refund) kind = "refund";
    else if (t.actions.length && t.received.length && out.size) kind = "trade";
    else if (t.actions.length && (out.size || reclaimable.length)) kind = "sent";
    else if (t.actions.length) kind = "internal";
    else kind = "received";
    for (const s of sources) if (!funding.includes(s.address)) funding.push(s.address);
    rows.push({
      kind,
      transaction: t.tx,
      block: t.block,
      time: await chain.time(t.block),
      out: rowOut,
      in: rowIn,
      ...(sources.length ? { funding: sources } : {}),
      ...(recipient ? { recipient } : {}),
      ...(fee ? { fee } : {}),
      ...(reclaimable.length ? { reclaimable } : {}),
      notes: [...notes].sort((a, b) => a - b),
    });
  }
  const balances = new Map<string, { shares: bigint; notes: number[] }>();
  for (const p of placed)
    if (p.owned && !view.isSpent(p.nf) && BigInt(p.note.shares) > 0n) {
      const b = balances.get(p.note.position) ?? { shares: 0n, notes: [] };
      b.shares += BigInt(p.note.shares);
      b.notes.push(p.index);
      balances.set(p.note.position, b);
    }
  return {
    rows,
    balances: [...balances].map(([position, b]) => ({ position, shares: b.shares.toString(), notes: b.notes })),
    fundingAddresses: funding,
  };
}

function safeParse(log: Log) {
  try {
    return ADAPTER_EVENTS.parseLog(log);
  } catch {
    return null;
  }
}

/** The rows of `activity` inside `scope`. */
export function rowsInScope(activity: StatementActivity, scope: StatementScope) {
  return scope.kind === "all"
    ? activity.rows
    : activity.rows.filter((r) => r.time >= scope.from && r.time <= scope.to);
}

// ---------------------------------------------------------------------------------------------
// Key proofs

/** The prover's `leaves` lines for a tree holding only `leaves` (zeros elsewhere). */
export function sparseLeaves(leaves: { leaf: number; cm: string }[]): string[] {
  const top = Math.max(...leaves.map((l) => l.leaf));
  const all = new Array<string>(top + 1).fill(ZeroHash);
  for (const l of leaves) all[l.leaf] = lower(l.cm);
  return [`0 ${all.join(" ")}`];
}

/** The witness of a key proof over `inputs` (one or two notes of one position). */
export function keyProofWitness(
  chainId: bigint,
  pool: string,
  digest: string,
  inputs: { file: NoteFile; leaf: number; cm: string }[],
): TransactWitness {
  return {
    chainId: Number(chainId),
    pool: lower(pool),
    // Already passed: the pool refuses to settle it (`Expired`), directly or in a batch.
    expiry: 0,
    memoHash: digest,
    in: inputs.map((i) => i.file),
    inIndex: inputs.map((i) => i.leaf),
    leaves: sparseLeaves(inputs),
  };
}

const ABI = AbiCoder.defaultAbiCoder();

/** The pool's BLAKE3 hasher, through eth_call: the root of a tree of one or two leaves. */
export function hasherReads(provider: Provider, hasher: string, blockTag?: number) {
  const call = async (data: string) => provider.call({ to: hasher, data, ...(blockTag !== undefined ? { blockTag } : {}) });
  let zeros: Promise<string[]> | undefined;
  const ladder = () =>
    (zeros ??= (async () => {
      const z = [ZeroHash];
      for (let l = 0; l < 32; l++) {
        const out = await call(ABI.encode(["bytes32", "bytes32"], [z[l], z[l]]));
        z.push(lower(ABI.decode(["bytes32"], out)[0]));
      }
      return z;
    })());
  const path = async (leaf: string, index: number, siblings: string[]) => {
    const out = await call(ABI.encode(["bytes32", "uint256", "bytes32[32]"], [leaf, index, siblings]));
    const nodes = ABI.decode(["bytes32[32]"], out)[0] as string[];
    return nodes.map(lower);
  };
  return {
    async sparseRoot(leaves: { leaf: number; cm: string }[]): Promise<string> {
      const z = await ladder();
      const base = z.slice(0, 32);
      if (leaves.length === 1) return (await path(leaves[0].cm, leaves[0].leaf, base))[31];
      const [x, y] = leaves;
      const h = 31 - Math.clz32(x.leaf ^ y.leaf);
      const yNodes = await path(y.cm, y.leaf, base);
      const siblings = [...base];
      siblings[h] = h === 0 ? lower(y.cm) : yNodes[h - 1];
      return (await path(x.cm, x.leaf, siblings))[31];
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Building

export interface StatementScreeningList {
  revision: string;
  checkedAt: number;
  isListed(address: string): boolean;
}

export type StatementBuildStep = "chain" | "screening" | "proving";

export interface BuildStatementOptions {
  scope?: StatementScope;
  audience?: string;
  reference?: string;
  /** The SEAL address to name (its key must be the wallet's). */
  address?: string;
  contracts?: StatementContracts;
  /** The deposit screening list; without one the statement has no screening. */
  screening?: () => Promise<StatementScreeningList | undefined>;
  onProgress?: (step: StatementBuildStep, done?: number, total?: number) => void;
  /** The maker's clock, unix seconds. */
  now?: () => number;
}

const placedOf = (helpers: StarkHelpers, scope: number[], pk: string) =>
  function place(note: StatementNote, index: number, nf?: string): Omit<Placed, "nf"> & { nf?: string } {
    const pre =
      note.kind === "note"
        ? helpers.precommitment(pk, note.blind)
        : helpers.pendPre(note.recipientPk, note.refundPk, note.rho);
    const cm = lower(helpers.noteCommitment(note.position, note.shares, pre));
    return {
      index,
      note,
      cm,
      nf: note.kind === "pending" ? lower(helpers.pendingNullifier(pre, cm, note.leaf, scope)) : nf,
      owned: note.kind === "note" || lower(note.recipientPk) === lower(pk),
    };
  };

/**
 * Build a statement of `wallet`'s account: its notes (all, or those a date range touches, and the
 * balance), the activity they make, the screening of every funding address, and its key proofs.
 */
export async function buildStatement(
  wallet: PositionWallet,
  options: BuildStatementOptions = {},
): Promise<{ statement: Statement; activity: StatementActivity }> {
  const { helpers, prove, rpc, chainId, pool, deploymentBlock } = wallet.options;
  const scope = options.scope ?? { kind: "all" };
  options.onProgress?.("chain");
  const view = await wallet.sync();
  const head = view.head;
  const pk = lower(wallet.pk);
  if (options.address && lower(decodeSealAddress(options.address).pk) !== pk)
    throw new Error("That SEAL address isn’t this account’s");
  const held = wallet
    .notes(view)
    .filter((n) => n.shares > 0n)
    .flatMap((n): { held: HeldNote; note: StatementNote }[] => {
      const f = n.file;
      if (f.recipientPk && f.refundPk && f.rho) {
        if (lower(f.recipientPk) !== pk && lower(f.refundPk) !== pk) return [];
        return [{ held: n, note: { kind: "pending", leaf: n.index, position: n.position, shares: n.shares.toString(), recipientPk: lower(f.recipientPk), refundPk: lower(f.refundPk), rho: f.rho } }];
      }
      // An ordinary note of another key (a payment link's) isn't the account's.
      const cm = helpers.noteCommitment(n.position, n.shares.toString(), helpers.precommitment(pk, f.blind));
      if (lower(cm) !== n.cm) return [];
      return [{ held: n, note: { kind: "note", leaf: n.index, position: n.position, shares: n.shares.toString(), blind: f.blind } }];
    });
  const place = placedOf(helpers, wallet.scope, pk);
  const contracts = options.contracts ?? {
    intentAdapter: wallet.options.adapters?.intent,
    rfqAdapter: wallet.options.adapters?.rfq,
    convertAdapter: wallet.options.adapters?.convert,
    depositAdapter: wallet.options.adapters?.deposit,
    depositAddressFactory: wallet.options.adapters?.depositAddressFactory,
  };
  const chain = chainReads(rpc, deploymentBlock);
  const all = held.map((h, i) => ({ ...place(h.note, i, h.held.nf), nf: h.held.nf }) as Placed);
  let chosen = held;
  if (scope.kind === "range") {
    const full = await statementActivity(all, view, chain, contracts);
    const keep = new Set<number>();
    for (const row of rowsInScope(full, scope)) row.notes.forEach((i) => keep.add(i));
    for (const b of full.balances) b.notes.forEach((i) => keep.add(i));
    chosen = held.filter((_, i) => keep.has(i));
  }
  // Computing a pending payment's nullifier needs no key. Only an ordinary note can bind
  // the report to this account's key, even when that note has been spent.
  if (!chosen.some(({ note }) => note.kind === "note"))
    throw new Error("A key proof needs an ordinary note in this report. Include a deposit or a claimed payment.");
  const placed = chosen.map((h, i) => ({ ...place(h.note, i, h.held.nf), nf: h.held.nf }) as Placed);
  const activity = await statementActivity(placed, view, chain, contracts);
  options.onProgress?.("screening");
  const list = activity.fundingAddresses.length ? await options.screening?.() : undefined;
  const body: StatementBody = {
    format: STATEMENT_FORMAT,
    version: STATEMENT_VERSION,
    deployment: { chainId: chainId.toString(), pool: lower(getAddress(pool)) },
    issuedAt: Math.floor(options.now?.() ?? Date.now() / 1000),
    asOf: { block: head.number, hash: lower(head.hash), time: head.timestamp },
    scope,
    ...(options.audience?.trim() ? { audience: options.audience.trim() } : {}),
    ...(options.reference?.trim() ? { reference: options.reference.trim() } : {}),
    account: { pk, ...(options.address ? { address: options.address } : {}) },
    notes: chosen.map((h) => h.note),
    ...(list
      ? {
          screening: {
            source: STATEMENT_SCREENING_SOURCE,
            revision: list.revision,
            checkedAt: list.checkedAt,
            addresses: activity.fundingAddresses.map((a) => ({ address: a, listed: list.isListed(a) })),
          },
        }
      : {}),
  };
  // Refuse what the verifier would refuse.
  parseStatement(JSON.parse(JSON.stringify({ ...body, proofs: [] })));
  const digest = statementDigest(body);
  // Pairs of ordinary notes of one position, one proof each.
  const groups = new Map<string, number[]>();
  chosen.forEach((h, i) => {
    if (h.note.kind !== "note") return;
    const g = groups.get(h.note.position) ?? [];
    g.push(i);
    groups.set(h.note.position, g);
  });
  const batches: number[][] = [];
  for (const g of groups.values()) for (let i = 0; i < g.length; i += 2) batches.push(g.slice(i, i + 2));
  const proofs: StatementKeyProof[] = [];
  for (const [k, batch] of batches.entries()) {
    options.onProgress?.("proving", k, batches.length);
    const witness = keyProofWitness(
      chainId,
      pool,
      digest,
      batch.map((i) => ({ file: chosen[i].held.file, leaf: chosen[i].held.index, cm: chosen[i].held.cm })),
    );
    const reply = await prove("transact", witness);
    const r: TransactResult = reply.result;
    if (!wallet.options.proofsVerifiedByProver && !helpers.verifyTransact(r.proof, r.publicValues))
      throw new Error("A key proof does not verify");
    batch.forEach((i, j) => {
      if (pvDigest(r.publicValues, 16 + 16 * j) !== chosen[i].held.nf)
        throw new Error("A key proof names another nullifier than the note’s");
    });
    proofs.push({ notes: batch, proof: r.proof, publicValues: r.publicValues });
  }
  options.onProgress?.("proving", batches.length, batches.length);
  return { statement: { ...body, proofs }, activity };
}

// ---------------------------------------------------------------------------------------------
// Verifying

export type StatementCheckStatus = "verified" | "failed";
export interface StatementCheck {
  status: StatementCheckStatus;
  text: string;
}
export interface StatementScreeningVerification {
  /** What the file states, per address, and what the list says now. */
  addresses: { address: string; stated?: boolean; now?: boolean }[];
  /** The list read now, when the verifier has one. */
  now?: { revision: string; checkedAt: number };
}
export interface StatementVerification {
  /** Every check passed. */
  valid: boolean;
  checks: StatementCheck[];
  activity?: StatementActivity;
  screening: StatementScreeningVerification;
}

export interface VerifyStatementOptions {
  helpers: StarkHelpers;
  /** The deployment the verifier trusts: the pool must be its pool. */
  deployment: {
    chainId: bigint;
    pool: string;
    deploymentBlock: number;
    contracts?: StatementContracts;
  };
  /** The screening list now, to compare with the file's. */
  screening?: () => Promise<StatementScreeningList | undefined>;
  /** A history to read the pool's logs through (the app's, with its cache). */
  history?: PoolHistory;
}

/**
 * Check `statement` against the chain through `provider`: the pool and the statement block, every
 * note's commitment at its leaf, every key proof (its verification, its tree, its digest, its
 * nullifiers), and then the activity, derived from the chain alone.
 */
export async function verifyStatement(
  statement: Statement,
  provider: Provider,
  options: VerifyStatementOptions,
): Promise<StatementVerification> {
  const checks: StatementCheck[] = [];
  const ok = (text: string) => checks.push({ status: "verified", text });
  const bad = (text: string) => checks.push({ status: "failed", text });
  const done = (activity?: StatementActivity, screening: StatementScreeningVerification = { addresses: [] }) => ({
    valid: checks.every((c) => c.status === "verified"),
    checks,
    activity,
    screening,
  });
  const { helpers, deployment } = options;
  const network = await provider.getNetwork();
  if (BigInt(statement.deployment.chainId) !== deployment.chainId || network.chainId !== deployment.chainId) {
    bad(`The statement is for chain ${statement.deployment.chainId}; this check reads chain ${network.chainId}.`);
    return done();
  }
  if (!same(statement.deployment.pool, deployment.pool)) {
    bad("The statement names another pool than this network’s SEAL pool.");
    return done();
  }
  ok("The pool is this network’s SEAL pool.");
  const block = await provider.getBlock(statement.asOf.block);
  if (!block || lower(block.hash ?? "") !== statement.asOf.hash || block.timestamp !== statement.asOf.time) {
    bad(`Block ${statement.asOf.block} on chain isn’t the statement’s: the chain reorganised, or the file was changed.`);
    return done();
  }
  ok(`The statement block ${statement.asOf.block} is on chain, at the stated time.`);
  const history =
    options.history ??
    new PoolHistory({ chainId: Number(deployment.chainId), pool: deployment.pool, deploymentBlock: deployment.deploymentBlock, provider });
  const synced = await history.sync();
  if (synced.head.number < statement.asOf.block) {
    bad("The RPC hasn’t reached the statement block yet.");
    return done();
  }
  const view = new PoolView(
    { number: block.number, hash: block.hash!, timestamp: block.timestamp },
    synced.logs.filter((l) => l.block <= statement.asOf.block),
  );
  const scope = helpers.scope(deployment.chainId, deployment.pool);
  const pk = statement.account.pk;
  const place = placedOf(helpers, scope, pk);
  const placed = statement.notes.map((n, i) => place(n, i));
  const listed = new Set(view.positions.map((p) => BigInt(p)));
  let openings = true;
  for (const p of placed) {
    if (!listed.has(BigInt(p.note.position))) {
      bad(`Note ${p.index + 1} is in a position this pool doesn’t list.`);
      openings = false;
    } else if (view.leaves[p.note.leaf] !== p.cm) {
      bad(`Note ${p.index + 1} doesn’t open to the commitment at leaf ${p.note.leaf}.`);
      openings = false;
    }
  }
  if (openings) ok(`All ${placed.length} notes open to their commitments on chain: their amounts are exact, and they are this account’s.`);

  // Key proofs: each ordinary note in exactly one.
  const digest = statementDigest(statement);
  const pool = new Contract(deployment.pool, SEAL_POOL_ABI, provider);
  const hasher = hasherReads(provider, String(await pool.hasher()));
  const ctx = Array.from(
    (await pool.transactCtx(ZeroAddress, ZeroAddress, 0, ZeroHash, digest, ZeroHash, 0)) as bigint[],
    Number,
  );
  const covered = new Map<number, number>();
  let proofsOk = statement.proofs.length > 0;
  if (!proofsOk) bad("The statement has no key proof: it isn’t made by the account’s key.");
  for (const [k, proof] of statement.proofs.entries()) {
    const at = `Key proof ${k + 1}`;
    const pv = proof.publicValues;
    const notes = proof.notes.map((i) => placed[i]);
    const fault = (() => {
      if (new Set(proof.notes).size !== proof.notes.length) return "lists a note twice";
      if (notes.some((p) => p.note.kind !== "note")) return "covers a note that isn’t an ordinary note";
      if (new Set(notes.map((p) => p.note.position)).size !== 1) return "covers two positions";
      if (proof.notes.some((i) => covered.has(i))) return "covers a note another proof covers";
      if (!pv.slice(110, 118).every((v, i) => v === ctx[i])) return "doesn’t sign this statement (its context isn’t the statement’s digest with an expired deadline)";
      if (!pv.slice(118, 123).every((v, i) => v === scope[i])) return "is for another pool";
      if (pv[123] !== 0) return "is a refund";
      if (!pv.slice(102, 110).every((v) => v === 0)) return "takes value out of the pool";
      if (!helpers.verifyTransact(proof.proof, pv)) return "doesn’t verify";
      return undefined;
    })();
    if (fault) {
      bad(`${at} ${fault}.`);
      proofsOk = false;
      continue;
    }
    const root = await hasher.sparseRoot(notes.map((p) => ({ leaf: p.note.leaf, cm: p.cm })));
    if (pvDigest(pv, 0) !== root) {
      bad(`${at} isn’t over the notes it names at their leaves.`);
      proofsOk = false;
      continue;
    }
    notes.forEach((p, j) => {
      p.nf = pvDigest(pv, 16 + 16 * j);
      covered.set(p.index, k);
    });
  }
  for (const p of placed)
    if (p.note.kind === "note" && !covered.has(p.index)) {
      bad(`Note ${p.index + 1} is in no key proof.`);
      proofsOk = false;
    }
  if (proofsOk)
    ok(`Key proofs verified (${statement.proofs.length}): made with the account’s key, over the listed notes, for this exact statement.`);
  if (!openings || !proofsOk) return done();

  const activity = await statementActivity(
    placed as Placed[],
    view,
    chainReads(provider, deployment.deploymentBlock),
    deployment.contracts ?? {},
  );
  ok(`The activity (${rowsInScope(activity, statement.scope).length} rows) and the balances are read from the chain.`);
  // The screening: the file's answers, and the list's now.
  const stated = new Map((statement.screening?.addresses ?? []).map((a) => [a.address, a.listed]));
  if (statement.screening) {
    const missing = activity.fundingAddresses.filter((a) => !stated.has(a));
    if (missing.length) bad(`Funding addresses the screening leaves out: ${missing.length}.`);
    else ok("The screening covers every funding address.");
  }
  let now: StatementScreeningList | undefined;
  try {
    now = await options.screening?.();
  } catch {
    now = undefined;
  }
  return done(activity, {
    addresses: activity.fundingAddresses.map((address) => ({
      address,
      stated: stated.get(address),
      now: now?.isListed(address),
    })),
    ...(now ? { now: { revision: now.revision, checkedAt: now.checkedAt } } : {}),
  });
}

/** Display: a position by id, from the deployment's positions. */
export function statementPosition(positions: readonly PoolPosition[], id: string) {
  return positions.find((p) => BigInt(p.id) === BigInt(id));
}
