// Account statements: the format, the key proof's nullifiers, the derived activity and the PDF.
// The chain-backed checks (the hasher's root, the pool's ctx) run in scripts/tests/integration/
// statement-fork.ts.
import { describe, expect, it, vi } from "vitest";
import { Interface, ZeroHash, getAddress, id, toBeHex, zeroPadValue, type Provider, type TransactionReceipt } from "ethers";
import { loadNodeProver } from "./testProver.js";
import { PoolView, type PoolEvent } from "./history.js";
import { pvDigest } from "./rfq.js";
import {
  STATEMENT_VERSION,
  StatementFormatError,
  canonicalJson,
  chainReads,
  keyProofWitness,
  parseStatement,
  rowsInScope,
  sparseLeaves,
  statementActivity,
  statementDigest,
  type Statement,
  type StatementChainReads,
} from "./statement.js";
import { readStatementFile, statementPdf, statementReport } from "./statementPdf.js";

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

describe("key proofs", () => {
  it("a tree that holds only the note gives the note's own nullifier, and the pool can't settle it", () => {
    const shares = "1000000";
    const cm = cmOf(shares);
    const leaf = 5;
    const witness = keyProofWitness(CHAIN, POOL, `0x${"11".repeat(32)}`, [
      { file: { sk, blind: BLIND, position: USDC.id, shares }, leaf, cm },
    ]);
    expect(witness.expiry).toBe(0);
    expect(sparseLeaves([{ leaf, cm }])[0].split(" ")).toHaveLength(leaf + 2);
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

  it("attributes a sponsored deposit to the owner of the matching commitment", async () => {
    const sponsored = (who: string, cm: string) => events.encodeEventLog(
      "SponsoredDeposit", [who, USDC.id, executor, 1_000_100, 100, 1_000_000, cm, ZeroHash],
    );
    const receipt = receiptWith(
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
