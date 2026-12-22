// Account statements: the format, the key proof's nullifiers, the derived activity and the PDF.
// The chain-backed checks (the hasher's root, the pool's ctx) run in scripts/tests/integration/
// statement-fork.ts.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Interface, Mnemonic, ZeroHash, getAddress, id, toBeHex, zeroPadValue, type Provider, type TransactionReceipt } from "ethers";
import { encodeSealAddress } from "./address.js";
import { REPOSITORY, loadNodeProver } from "./testProver.js";
import { nodeProve } from "./types.js";
import { PoolView, type PoolEvent } from "./history.js";
import { positionId } from "./position.js";
import { pvDigest } from "./rfq.js";
import {
  STATEMENT_LIMITS,
  STATEMENT_VERSION,
  StatementFormatError,
  buildStatement,
  verifyStatement,
  canonicalJson,
  chainReads,
  keyProofWitness,
  parseStatement,
  rowsInScope,
  statementActivity,
  statementDigest,
  type Statement,
  type StatementChainReads,
} from "./statement.js";
import { readStatementFile, statementPdf, statementReport } from "./statementPdf.js";
import { emptyPositionWalletState, PositionWallet } from "./wallet.js";

const h = await loadNodeProver();
const WORDS =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const USDC = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000011",
  token: "0x0000000000000000000000000000000000000011",
  mode: "idle" as const,
  symbol: "USDC",
  decimals: 6,
};
const pk = h.accountPk(WORDS).toLowerCase();
const sk = h.depositNote(WORDS, CHAIN, POOL).sk;
const scope = h.scope(CHAIN, POOL);
const BLIND = [1, 2, 3, 4, 5, 6, 7];
const cmOf = (shares: string, blind = BLIND) =>
  h.noteCommitment(USDC.id, shares, h.precommitment(pk, blind)).toLowerCase();

const base = (): Statement => ({
  format: "seal.statement",
  version: STATEMENT_VERSION,
  deployment: { chainId: CHAIN.toString(), pool: POOL },
  issuedAt: 1_800_000_000,
  asOf: { block: 10, hash: `0x${"ab".repeat(32)}`, time: 1_800_000_000 },
  scope: { kind: "all" },
  account: { pk },
  notes: [{ kind: "note", leaf: 0, position: USDC.id, shares: "1000000", blind: BLIND }],
  proofs: [{ notes: [0], proof: "0x00", publicValues: new Array(76).fill(0) }],
});

describe("format", () => {
  it("canonical JSON sorts keys and leaves out undefined", () => {
    expect(canonicalJson({ b: 1, a: [true, "x"], c: undefined })).toBe('{"a":[true,"x"],"b":1}');
    expect(() => canonicalJson({ a: 1.5 })).toThrow(StatementFormatError);
    expect(() => canonicalJson([1n])).toThrow(StatementFormatError);
  });
  it("the digest ignores the proofs and covers everything else", () => {
    const s = base();
    expect(statementDigest({ ...s, proofs: [] })).toBe(statementDigest(s));
    expect(statementDigest({ ...s, audience: "x" })).not.toBe(statementDigest(s));
  });
  it("parses its own output and refuses other versions, unknown fields and foreign notes", () => {
    const s = base();
    expect(parseStatement(JSON.stringify(s))).toEqual(s);
    expect(() => parseStatement({ ...s, version: 1 })).toThrow(/version 1 isn’t supported/);
    expect(() => parseStatement({ ...s, signature: "0x" })).toThrow(/unknown field signature/);
    expect(() =>
      parseStatement({
        ...s,
        notes: [{ kind: "pending", leaf: 0, position: USDC.id, shares: "1", recipientPk: ZeroHash, refundPk: ZeroHash, rho: BLIND }],
      }),
    ).toThrow(/not a payment to or from this account/);
    expect(() => parseStatement({ ...s, notes: [s.notes[0], s.notes[0]] })).toThrow(/leaf twice/);
  });

  it("preserves the largest representable leaf, share amount and field word in JSON", () => {
    const s = base();
    s.notes[0].leaf = STATEMENT_LIMITS.leaf - 1;
    s.notes[0].shares = ((1n << 128n) - 1n).toString();
    s.proofs[0].publicValues[0] = 2_130_706_432;
    s.reference = "a".repeat(STATEMENT_LIMITS.text);
    expect(parseStatement(canonicalJson(s))).toEqual(s);
  });

  it.each([
    ["leaf", STATEMENT_LIMITS.leaf, "expected a non-negative integer"],
    ["shares", (1n << 128n).toString(), "expected a 128-bit decimal string"],
    ["shares", "01", "expected a 128-bit decimal string"],
    ["position", toBeHex(1n << 161n, 32), "expected a position id"],
  ] as const)("refuses notes[0].%s = %s and identifies the field", (field, value, reason) => {
    const s = base();
    const notes = [{ ...s.notes[0], [field]: value }];
    expect(() => parseStatement({ ...s, notes })).toThrow(`notes[0].${field}: ${reason}`);
  });

  it("rejects a word at the field modulus even when the proof length is correct", () => {
    const s = base();
    s.proofs[0].publicValues[75] = 2_130_706_433;
    expect(() => parseStatement(s)).toThrow("proofs[0].publicValues[75]");
  });

  it("identifies malformed JSON, noncanonical scope and malformed account or proof fields", () => {
    const s = base();
    expect(() => parseStatement("{")).toThrow("statement: not JSON");
    expect(() => parseStatement({ ...s, scope: { kind: "all", from: 0 } })).toThrow("scope: expected all or range");
    expect(() => parseStatement({ ...s, account: { pk, address: POOL } })).toThrow("account.address: expected a SEAL address");
    expect(() => parseStatement({ ...s, reference: "a".repeat(STATEMENT_LIMITS.text + 1) })).toThrow("reference: expected text");
    expect(() => parseStatement({ ...s, proofs: [{ ...s.proofs[0], proof: "0xabc" }] })).toThrow("proofs[0].proof: expected hex");
  });
});

describe("reading a statement file", () => {
  const encode = (data: string) => new TextEncoder().encode(data);

  it("accepts a plain JSON file as an ArrayBuffer and reports misplaced files", async () => {
    const s = base();
    const bytes = encode(`  ${JSON.stringify(s)}\n`);
    expect(await readStatementFile(bytes.buffer)).toEqual(s);
    await expect(readStatementFile(encode("plain text"))).rejects.toThrow(/isn’t a PDF/);
    await expect(readStatementFile(encode("%PDF-1.7\n%%EOF"))).rejects.toThrow(/no SEAL statement/);
  });

  it("reports the reason a statement embedded in a PDF cannot be opened", async () => {
    const invalid = JSON.stringify({ ...base(), version: 1 });
    const file = encode(`%PDF-1.7\n1 0 obj\n<< /Type /EmbeddedFile /Length ${encode(invalid).length} >>\n` +
      `stream\n${invalid}\nendstream\nendobj\n%%EOF`);
    await expect(readStatementFile(file)).rejects.toThrow(/inside this PDF.*version 1 isn’t supported/);
  });

  it("distinguishes a repeated attachment from two different statements", async () => {
    const s = base();
    const make = (statement: Statement) =>
      statementPdf(statement, { rows: [], balances: [], fundingAddresses: [] }, { positions: [USDC] });
    // Concatenate writer outputs to exercise the reader’s search for embedded streams.
    const pdf = make(s);
    const append = (extra: Uint8Array) => {
      const file = new Uint8Array(pdf.length + extra.length);
      file.set(pdf);
      file.set(extra, pdf.length);
      return file;
    };
    expect(await readStatementFile(append(pdf))).toEqual(s);
    await expect(readStatementFile(append(make({ ...s, audience: "another reader" })))).rejects.toThrow(
      /more than one statement/,
    );
  });
});

describe("statement selection", () => {
  const otherPk = h.accountPk(Mnemonic.fromEntropy(new Uint8Array(32).fill(7)).phrase);
  function account(input: "empty" | "pending" | "spent" | "ordinary") {
    const state = emptyPositionWalletState(CHAIN, POOL);
    const rpc = { getBlock: async (block: number) => ({ timestamp: block * 100 }) } as unknown as Provider;
    const prove = vi.fn(async (): Promise<never> => {
      throw new Error("Started a key proof");
    });
    const wallet = new PositionWallet({
      chainId: CHAIN, pool: POOL, deploymentBlock: 0, words: WORDS, positions: [USDC], rpc,
      state, helpers: h, prove, save: async () => {},
    });
    const at = { block: 1, tx: id("receive") };
    const logs: PoolEvent[] = [
      { ...at, index: 0, event: "PositionRegistered", positionId: USDC.id, token: USDC.token, mode: 0 },
    ];
    if (input !== "empty") {
      const shares = "100";
      const pending = { recipientPk: pk, refundPk: otherPk, rho: BLIND };
      const cm = input === "pending"
        ? h.noteCommitment(USDC.id, shares, h.pendPre(pk, pending.refundPk, BLIND))
        : cmOf(shares);
      state.notes.push({
        cm, position: USDC.id, shares, source: "received",
        ...(input === "pending" ? { pending } : { blind: BLIND }),
      });
      logs.push({
        ...at, index: 1, event: "Transact", nf: [toBeHex(1, 32), toBeHex(2, 32)],
        cm: [cm, toBeHex(3, 32), toBeHex(4, 32)], firstIndex: 0, memoHash: ZeroHash, hint: ZeroHash,
      });
      if (input === "spent") {
        const nf = h.nullifier(sk, cm, 0, scope);
        logs.push({
          block: 2, index: 0, tx: id("spent"), event: "Transact", nf: [nf, toBeHex(5, 32)],
          cm: [toBeHex(6, 32), toBeHex(7, 32), toBeHex(8, 32)], firstIndex: 3, memoHash: ZeroHash, hint: ZeroHash,
        });
      }
    }
    const view = new PoolView({ number: 3, hash: id("head"), timestamp: 300 }, logs);
    vi.spyOn(wallet.history, "sync").mockResolvedValue(view);
    return { wallet, prove };
  }

  const later = { kind: "range" as const, from: 201, to: 300 };

  it("reports lagging pool history even when the statement block is available", async () => {
    const { wallet } = account("ordinary");
    const statement = base();
    const { block, hash, time } = statement.asOf;
    const rpc = {
      getNetwork: async () => ({ chainId: CHAIN }),
      getBlock: async () => ({ number: block, hash, timestamp: time }),
    } as unknown as Provider;
    const result = await verifyStatement(statement, rpc, {
      deployment: { chainId: CHAIN, pool: POOL, deploymentBlock: 0 },
      helpers: h,
      history: wallet.history,
    });
    expect(result.valid).toBe(false);
    expect(result.activity).toBeUndefined();
    expect(result.checks.filter((c) => c.status === "failed")).toEqual([
      { status: "failed", text: "The RPC hasn’t reached the statement block yet." },
    ]);
  });

  it("checks the account key before proving the selected notes", async () => {
    const { wallet, prove } = account("ordinary");
    const address = encodeSealAddress({ pk: otherPk, viewingKey: wallet.viewingPublicKey });
    await expect(buildStatement(wallet, { address })).rejects.toThrow("isn’t this account’s");
    expect(prove).not.toHaveBeenCalled();
  });

  it("requires a verified proof for the notes in this statement", async () => {
    const { wallet } = account("ordinary");
    const fixture = "seal-pool/packages/contracts/test/fixtures/seal/transact-withdraw-p100t.json";
    const { calldata: proof, pv: publicValues } = JSON.parse(
      readFileSync(REPOSITORY + fixture, "utf8"),
    ) as { calldata: string; pv: number[] };
    expect(h.verifyTransact(proof, publicValues)).toBe(true);

    wallet.options.prove = nodeProve({ ...h, proveTransact: () => ({ proof: "0x", publicValues }) });
    await expect(buildStatement(wallet)).rejects.toThrow("A key proof does not verify");

    // The withdrawal verifies in isolation, but it names a different note.
    wallet.options.prove = nodeProve({ ...h, proveTransact: () => ({ proof, publicValues }) });
    await expect(buildStatement(wallet)).rejects.toThrow("A key proof names another nullifier");
  });

  it.each(["empty", "pending", "spent"] as const)("refuses a report without a key proof (%s)", async (input) => {
    const { wallet, prove } = account(input);
    const onProgress = vi.fn();
    await expect(buildStatement(wallet, { scope: input === "spent" ? later : undefined, onProgress }))
      .rejects.toThrow("A key proof needs an ordinary note");
    expect(prove).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalledWith("screening");
  });

  it.each(["spent", "ordinary"] as const)("keeps an ordinary note in scope for its key proof (%s)", async (input) => {
    const { wallet, prove } = account(input);
    // An unspent balance belongs in the report even when the receipt predates the range.
    await expect(buildStatement(wallet, { scope: input === "ordinary" ? later : undefined }))
      .rejects.toThrow("Started a key proof");
    expect(prove).toHaveBeenCalledOnce();
  });
});

describe("key proofs", () => {
  it("a tree that holds only the note gives the note's own nullifier, and the pool can't settle it", () => {
    const shares = "1000000";
    const cm = cmOf(shares);
    const leaf = 5;
    const input = (at: number) => [
      { file: { sk, blind: BLIND, position: USDC.id, shares }, leaf: at, cm },
    ];
    const witness = keyProofWitness(h, CHAIN, POOL, `0x${"11".repeat(32)}`, input(leaf));
    expect(witness.expiry).toBe(0);
    // The root of a tree that holds only the note and its path: 32 siblings at any leaf.
    expect(witness.leaves).toBeUndefined();
    expect(witness.paths).toHaveLength(1);
    expect(witness.paths![0]).toHaveLength(32);
    const far = keyProofWitness(h, CHAIN, POOL, `0x${"11".repeat(32)}`, input(2 ** 31));
    expect(JSON.stringify(far.paths).length).toBe(JSON.stringify(witness.paths).length);
    const r = h.proveTransact(JSON.stringify(witness)) as { proof: string; publicValues: number[] };
    expect(h.verifyTransact(r.proof, r.publicValues)).toBe(true);
    expect(pvDigest(r.publicValues, 8)).toBe(h.nullifier(sk, cm, leaf, scope).toLowerCase());
    // No value leaves the pool, and it is no refund.
    expect(r.publicValues.slice(54, 62).every((v) => v === 0)).toBe(true);
    expect(r.publicValues[75]).toBe(0);
  }, 120_000);
});

describe("funding history", () => {
  it("retries smaller block ranges with the same token and recipient, without gaps", async () => {
    const ranges: [number, number][] = [];
    const topic = id("Transfer(address,address,uint256)");
    const to = zeroPadValue(POOL, 32);
    const getLogs = vi.fn(async ({ address, topics, fromBlock, toBlock }) => {
      expect(address).toBe(USDC.token);
      expect(topics).toEqual([topic, null, to]);
      if (toBlock - fromBlock + 1 > 25_000) throw new Error("RPC range limit");
      ranges.push([fromBlock, toBlock]);
      return [{ topics: [topic, zeroPadValue(toBeHex(fromBlock), 32), to] }];
    });
    const reads = chainReads({ getLogs } as unknown as Provider, 101);
    expect(await reads.transfersInto(USDC.token, POOL, 100)).toEqual([]);
    expect(getLogs).not.toHaveBeenCalled();
    expect(await reads.transfersInto(USDC.token, POOL, 50_101)).toEqual(
      [101, 25_101, 50_101].map((n) => getAddress(toBeHex(n, 20))),
    );
    expect(ranges).toEqual([[101, 25_100], [25_101, 50_100], [50_101, 50_101]]);
  });

  it("propagates a failure at a single block instead of reporting no senders", async () => {
    const error = new Error("unavailable block");
    const getLogs = vi.fn().mockRejectedValue(error);
    const reads = chainReads({ getLogs } as unknown as Provider, 17);
    await expect(reads.transfersInto(USDC.token, POOL, 17)).rejects.toBe(error);
    expect(getLogs).toHaveBeenLastCalledWith(expect.objectContaining({ fromBlock: 17, toBlock: 17 }));
  });
});

describe("activity", () => {
  const at = (block: number, index: number, tx: string) => ({ block, index, tx });
  const nfA = `0x${"0a".repeat(32)}`;
  const deposited = cmOf("1000000");
  const change = cmOf("400000", [7, 6, 5, 4, 3, 2, 1]);
  const logs: PoolEvent[] = [
    { ...at(1, 0, "0x01"), event: "PositionRegistered", positionId: USDC.id, token: USDC.token, mode: 0 },
    { ...at(2, 0, "0x02"), event: "Deposit", positionId: USDC.id, cm: deposited, leaf: 0, amount: "1000000", shares: "1000000", hint: ZeroHash },
    { ...at(3, 0, "0x03"), event: "Transact", nf: [nfA, `0x${"0b".repeat(32)}`], cm: [`0x${"0c".repeat(32)}`, change, `0x${"0d".repeat(32)}`], firstIndex: 1, memoHash: ZeroHash, hint: ZeroHash },
    { ...at(3, 1, "0x03"), event: "Payout", positionId: USDC.id, shares: "600000", assets: "600000", recipient: "0x00000000000000000000000000000000000000b0", relayer: "0x00000000000000000000000000000000000000b1", fee: "1000" },
  ];
  const view = new PoolView({ number: 4, hash: ZeroHash, timestamp: 400 }, logs);
  const chain: StatementChainReads = {
    receipt: async () => ({ logs: [] }) as never,
    sender: async () => "0x00000000000000000000000000000000000000C0",
    time: async (block) => block * 100,
    transfersInto: async () => [],
  };
  const notes = [
    { index: 0, note: { kind: "note" as const, leaf: 0, position: USDC.id, shares: "1000000", blind: BLIND }, cm: deposited, nf: nfA, owned: true },
    { index: 1, note: { kind: "note" as const, leaf: 2, position: USDC.id, shares: "400000", blind: [7, 6, 5, 4, 3, 2, 1] }, cm: change, nf: `0x${"0e".repeat(32)}`, owned: true },
  ];
  it("derives a deposit with its funding address and a withdrawal with its recipient", async () => {
    const activity = await statementActivity(notes, view, chain, {});
    expect(activity.rows.map((r) => r.kind)).toEqual(["deposit", "withdrawal"]);
    expect(activity.rows[0].funding).toEqual([{ address: "0x00000000000000000000000000000000000000C0", via: "sender" }]);
    expect(activity.rows[1]).toMatchObject({
      recipient: "0x00000000000000000000000000000000000000B0",
      out: [{ position: USDC.id, value: "600000", unit: "tokens" }],
      fee: { value: "1000" },
      time: 300,
    });
    expect(activity.balances).toEqual([{ position: USDC.id, shares: "400000", notes: [1] }]);
    expect(activity.fundingAddresses).toEqual(["0x00000000000000000000000000000000000000C0"]);
  });
  it.each(["open", "claimed", "refunded"] as const)("accounts for a sent payment that is %s", async (status) => {
    const recipientPk = h.accountPk("zoo ".repeat(23) + "vote");
    const payment = {
      kind: "pending" as const, leaf: 1, position: USDC.id, shares: "600000", recipientPk, refundPk: pk, rho: BLIND,
    };
    const pre = h.pendPre(recipientPk, pk, payment.rho);
    const cm = h.noteCommitment(USDC.id, payment.shares, pre);
    const nf = h.pendingNullifier(pre, cm, payment.leaf, scope);
    const placed = [...notes, { index: 2, note: payment, cm, nf, owned: false }];
    const history: PoolEvent[] = [
      ...logs.slice(0, 2),
      { ...at(3, 0, "0x03"), event: "Transact", nf: [nfA, id("unused input")],
        cm: [cm, change, id("unused output")], firstIndex: 1, memoHash: ZeroHash, hint: ZeroHash },
    ];
    if (status !== "open") {
      // A claim and a refund consume the same nullifier. Only the refund creates our own output.
      const blind = [2, 3, 4, 5, 6, 7, 8];
      const key = status === "refunded" ? pk : recipientPk;
      const returned = h.noteCommitment(USDC.id, payment.shares, h.precommitment(key, blind));
      history.push({ ...at(4, 0, "0x04"), event: "Transact", nf: [nf, id("other input")],
        cm: [returned, id("other output"), id("last output")], firstIndex: 4, memoHash: ZeroHash, hint: ZeroHash });
      if (status === "refunded") placed.push({
        index: 3, owned: true, cm: returned, nf: h.nullifier(sk, returned, 4, scope),
        note: { kind: "note", leaf: 4, position: USDC.id, shares: payment.shares, blind },
      });
    }
    const snapshot = new PoolView({ number: 4, hash: ZeroHash, timestamp: 400 }, history);
    const activity = await statementActivity(placed, snapshot, chain, {});
    const transfer = { position: USDC.id, value: payment.shares, unit: "shares" };
    expect(activity.rows[1].out).toEqual([transfer]);
    expect(activity.rows[1].reclaimable).toEqual([{
      amount: transfer, status, ...(status === "open" ? {} : { transaction: "0x04" }),
    }]);
    if (status === "refunded") {
      expect(activity.rows[2]).toMatchObject({ kind: "refund", in: [transfer], out: [], transaction: "0x04" });
      expect(activity.balances).toEqual([{ position: USDC.id, shares: "1000000", notes: [1, 3] }]);
    } else {
      expect(activity.rows.map((row) => row.kind)).toEqual(["deposit", "sent"]);
      expect(activity.balances).toEqual([{ position: USDC.id, shares: "400000", notes: [1] }]);
    }
  });

  const adapter = "0x0000000000000000000000000000000000000012";
  const owner = "0x0000000000000000000000000000000000000013";
  const executor = "0x0000000000000000000000000000000000000014";
  const account = "0x0000000000000000000000000000000000000015";
  const events = new Interface([
    "event SponsoredDeposit(address indexed, uint256 indexed, address indexed, uint256, uint256, uint256, bytes32, bytes32)",
    "event Swept(address indexed, address indexed, uint256, uint256, bytes32)",
  ]);
  function receiptWith(...logs: { address: string; topics: string[]; data: string }[]) {
    return async () => ({ logs }) as unknown as TransactionReceipt;
  }

  it.each([
    ["intentAdapter", "swap"],
    ["convertAdapter", "conversion"],
  ] as const)("attributes a deposit through %s without reporting the executor as a funding source", async (field, kind) => {
    const receipt = receiptWith({ address: adapter, topics: [], data: "0x" });
    const sender = vi.fn(chain.sender);
    const activity = await statementActivity(notes, view, { ...chain, receipt, sender }, { [field]: adapter });
    expect(activity.rows[0]).toMatchObject({
      kind,
      in: [{ position: USDC.id, value: "1000000", unit: "tokens" }],
    });
    expect(activity.rows[0].funding).toBeUndefined();
    const report = statementReport(base(), activity, { positions: [USDC] });
    expect(report.rows[0].party).toEqual([
      { text: kind === "swap" ? "SEAL intents contract" : "Within this account" },
    ]);
    expect(activity.fundingAddresses).toEqual([]);
    expect(sender).not.toHaveBeenCalled();
  });

  it("attributes a sponsored deposit to the owner of the matching commitment", async () => {
    const sponsored = (who: string, cm: string) => events.encodeEventLog(
      "SponsoredDeposit", [who, USDC.id, executor, 1_000_100, 100, 1_000_000, cm, ZeroHash],
    );
    const receipt = receiptWith(
      // Skip an unrelated anonymous log before finding the matching event.
      { address: adapter, topics: [], data: "0x" },
      { address: POOL, ...sponsored(executor, deposited) },
      { address: adapter, ...sponsored(executor, change) },
      { address: adapter, ...sponsored(owner, deposited) },
    );
    const activity = await statementActivity(notes, view, { ...chain, receipt }, { depositAdapter: adapter });
    expect(activity.rows[0].funding).toEqual([{ address: owner, via: "sponsored" }]);
    expect(activity.fundingAddresses).toEqual([owner]);
  });

  it.each([
    { senders: [owner, owner, executor], expected: [owner, executor] },
    { senders: [], expected: [account] },
  ])("uses distinct senders through the sweep block, falling back to the deposit address for $senders", async ({ senders, expected }) => {
    const swept = events.encodeEventLog("Swept", [account, executor, 1_000_100, 100, deposited]);
    const receipt = receiptWith({ address: adapter, ...swept });
    const transfersInto = vi.fn().mockResolvedValue(senders);
    const activity = await statementActivity(notes, view, { ...chain, receipt, transfersInto }, { depositAddressFactory: adapter });
    expect(transfersInto).toHaveBeenCalledExactlyOnceWith(USDC.token, account, 2);
    expect(activity.rows[0].funding).toEqual(expected.map((address) => ({
      address, via: "deposit-address", depositAddress: account,
    })));
    expect(activity.fundingAddresses).toEqual(expected);
    const report = statementReport(base(), activity, { positions: [USDC] });
    expect(report.rows[0].party.map((p) => p.text)).toEqual(expected.flatMap((address) => [
      address,
      address === account ? "deposit address (no token transfers found)" : `through deposit address ${account}`,
    ]));
  });

  it("includes both boundary seconds in a date range without changing the complete activity", async () => {
    const activity = await statementActivity(notes, view, chain, {});
    const within = (from: number, to: number) =>
      rowsInScope(activity, { kind: "range", from, to }).map((row) => row.kind);
    expect(within(200, 300)).toEqual(["deposit", "withdrawal"]);
    expect(within(201, 299)).toEqual([]);
    expect(within(300, 300)).toEqual(["withdrawal"]);
    expect(rowsInScope(activity, { kind: "all" })).toHaveLength(2);
    const statement: Statement = { ...base(), scope: { kind: "range", from: 201, to: 300 } };
    const report = statementReport(statement, activity, { positions: [USDC] });
    expect(report.rows.map((row) => row.type)).toEqual(["Withdrawal"]);
    expect(await readStatementFile(statementPdf(statement, activity, { positions: [USDC] }))).toEqual(statement);
  });

  it("keeps earning share units and transaction links on a multi-page statement", async () => {
    const earning = { ...USDC, id: positionId(USDC.token, "aave"), mode: "aave" as const };
    const statement = base();
    const positions = [USDC, earning];
    const history: PoolEvent[] = [
      { ...at(1, 0, id("register")), event: "PositionRegistered", positionId: earning.id, token: earning.token, mode: 1 },
    ];
    const incoming = Array.from({ length: 48 }, (_, index) => {
      const blind = [index + 1, ...BLIND.slice(1)];
      const note = { kind: "note" as const, leaf: 3 * index, position: earning.id, shares: "1250000000000", blind };
      const cm = h.noteCommitment(note.position, note.shares, h.precommitment(pk, blind));
      history.push({
        ...at(2 + index, 0, id(`transfer ${index}`)),
        event: "Transact",
        nf: [id(`first input ${index}`), id(`second input ${index}`)],
        cm: [cm, id(`change ${index}`), id(`other output ${index}`)],
        firstIndex: note.leaf,
        memoHash: ZeroHash,
        hint: ZeroHash,
      });
      return { index, note, cm, nf: h.nullifier(sk, cm, note.leaf, scope), owned: true };
    });
    const snapshot = new PoolView({ number: 50, hash: ZeroHash, timestamp: 5000 }, history);
    const activity = await statementActivity(incoming, snapshot, chain, {});
    statement.asOf = { block: 50, hash: ZeroHash, time: 5000 };
    statement.notes = incoming.map(({ note }) => note);
    // This tests the attachment format. The fork suite verifies the proof contents.
    const formatFixture = statement.proofs[0];
    statement.proofs = Array.from({ length: incoming.length / 2 }, (_, i) => ({
      ...formatFixture, notes: [2 * i, 2 * i + 1],
    }));
    const report = statementReport(statement, activity, { positions });
    expect(report.shares).toBe(true);
    expect(report.rows).toHaveLength(48);
    expect(report.balances).toEqual([{ amount: "60", asset: "USDC (earning)", position: earning.id, shares: true }]);
    expect(report.rows[0].in).toEqual([{ amount: "1.25", asset: "USDC (earning)", shares: true }]);
    const pdf = statementPdf(statement, activity, { positions });
    const text = new TextDecoder("latin1").decode(pdf);
    expect(text.match(/\/Type \/Page /g)?.length).toBeGreaterThan(1);
    expect(text).toContain("Amounts marked * are pool shares");
    for (const row of activity.rows) expect(text).toContain(`https://sepolia.etherscan.io/tx/${row.transaction}`);
    expect(await readStatementFile(pdf)).toEqual(statement);
  });

  it("prints it to a PDF that carries the statement", async () => {
    const activity = await statementActivity(notes, view, chain, {});
    const statement = base();
    const report = statementReport(statement, activity, { positions: [USDC] });
    expect(report.rows.map((r) => [r.type, r.out.map((a) => `${a.amount} ${a.asset}`)])).toEqual([
      ["Deposit", []],
      ["Withdrawal", ["0.6 USDC"]],
    ]);
    expect(report.balances[0].amount).toBe("0.4");
    const pdf = statementPdf(statement, activity, { positions: [USDC], network: "Sepolia" });
    expect(new TextDecoder("latin1").decode(pdf.slice(0, 8))).toBe("%PDF-1.7");
    expect(await readStatementFile(pdf)).toEqual(statement);
  });
});
