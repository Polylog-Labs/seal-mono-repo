/**
 * The TS side of the relayer's wire contract on the hash-based pool
 * (`scripts/tests/fixtures/relayer-wire/hash-based/`, built by the relayer's `relay_wire.rs`):
 * `tsc` checks every file against `types.ts`, and this test checks what types cannot: exact key
 * sets, literal values, hex and base64 formats, the frame of each submission, each memo's hash,
 * and that the sealed vector opens to its submission's frame with the SDK's X-Wing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { AbiCoder, keccak256, toUtf8Bytes } from "ethers";
import { XWingKey } from "@seal-pool/sdk";
import {
  CONSOLIDATE_VALUES,
  ENVELOPE_FORMAT,
  MAX_JSON_BYTES,
  MAX_PROOF_BYTES,
  MEMO_BYTES,
  MEMO_FORMAT,
  OPERATIONS,
  SIZE_CLASSES,
  TRANSACT_VALUES,
  type Action,
  type Quote,
  type SealedVector,
  type SubmissionVector,
} from "../fixtures/relayer-wire/hash-based/types.ts";

const dir = new URL("../fixtures/relayer-wire/hash-based/", import.meta.url);
const root = new URL("../../../", import.meta.url);
const load = async (name: string) =>
  JSON.parse(await readFile(new URL(`${name}.json`, dir), "utf8"));

const P = 0x7f000001;
const hexOf = (bytes: number) => new RegExp(`^0x[0-9a-f]{${bytes * 2}}$`);
const isAddress = (v: unknown) => typeof v === "string" && hexOf(20).test(v);
const isWord = (v: unknown) => typeof v === "string" && hexOf(32).test(v);
const isDecimal = (v: unknown) =>
  typeof v === "string" && /^(0|[1-9][0-9]*)$/.test(v);
const keys = (value: object, expected: string[], optional: string[] = []) => {
  const present = Object.keys(value);
  for (const key of expected)
    assert.ok(present.includes(key), `missing ${key}`);
  for (const key of present)
    assert.ok(
      expected.includes(key) || optional.includes(key),
      `unexpected ${key}`,
    );
};
const fromBase64 = (text: string) => {
  assert.match(text, /^[A-Za-z0-9+/]*={0,2}$/);
  return new Uint8Array(Buffer.from(text, "base64"));
};

function checkQuote(quote: Quote) {
  keys(
    quote,
    [
      "id",
      "operation",
      "chainId",
      "pool",
      "relayer",
      "feePosition",
      "fee",
      "newRoot",
      "deadline",
      "sizeClass",
      "transport",
      "submissionKey",
      "networkCost",
      "signature",
    ],
    ["feeNote"],
  );
  assert.equal(typeof quote.newRoot, "boolean");
  assert.match(quote.id, /^[0-9a-f]{64}$/);
  assert.ok(OPERATIONS.includes(quote.operation));
  assert.ok(isDecimal(quote.chainId) && isDecimal(quote.fee));
  assert.ok(isDecimal(quote.deadline));
  assert.ok(isAddress(quote.pool) && isAddress(quote.relayer));
  assert.ok(isWord(quote.feePosition));
  assert.equal(BigInt(quote.feePosition) >> 161n, 0n, "position bits");
  assert.equal(quote.transport, "private-queue");
  assert.ok(hexOf(1216).test(quote.submissionKey));
  assert.ok(hexOf(65).test(quote.signature));
  assert.equal(
    quote.sizeClass,
    SIZE_CLASSES[quote.operation === "consolidate" ? 1 : 0],
  );
  if (quote.operation === "withdraw") assert.equal(quote.feeNote, undefined);
  else {
    keys(quote.feeNote!, ["pre"]);
    assert.ok(isWord(quote.feeNote!.pre));
  }
}

function checkAction(action: Action, quote: Quote) {
  const common = ["kind", "proof", "memo", "pv", "relayer", "memoHash", "hint"];
  if (action.kind === "transact") {
    keys(action, [...common, "expiry", "recipient", "fee", "actionHash"]);
    assert.equal(action.pv.length, TRANSACT_VALUES);
    assert.ok(isAddress(action.recipient) && isDecimal(action.fee));
    assert.equal(BigInt(action.actionHash), 0n);
    const publicOut = action.pv
      .slice(54, 62)
      .reduce((sum, limb, k) => sum + (BigInt(limb) << BigInt(16 * k)), 0n);
    if (quote.operation === "withdraw") {
      assert.equal(action.fee, quote.fee);
      assert.ok(publicOut > 0n);
      assert.notEqual(BigInt(action.recipient), 0n);
    } else {
      assert.equal(action.fee, "0");
      assert.equal(publicOut, 0n);
    }
  } else {
    assert.equal(action.kind, "consolidate");
    keys(action, [...common, "expiry"]);
    assert.equal(action.pv.length, CONSOLIDATE_VALUES);
  }
  assert.ok(action.pv.every((v) => Number.isInteger(v) && v >= 0 && v < P));
  assert.equal(action.relayer, quote.relayer);
  assert.equal(action.expiry, quote.deadline);
  assert.ok(isWord(action.memoHash) && isWord(action.hint));
}

/** The frame of a submission vector: `be32(len(json)) ‖ json ‖ attachments ‖ zeros`. */
function frame(vector: SubmissionVector): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(vector.submission));
  assert.ok(json.length <= MAX_JSON_BYTES);
  const out = new Uint8Array(vector.class);
  new DataView(out.buffer).setUint32(0, json.length);
  out.set(json, 4);
  let at = 4 + json.length;
  for (const attachment of vector.attachments) {
    const bytes = fromBase64(attachment);
    out.set(bytes, at);
    at += bytes.length;
  }
  assert.ok(at <= vector.class);
  return out;
}

test("tsc checks every vector against the wire types", () => {
  execFileSync(
    fileURLToPath(new URL("node_modules/.bin/tsc", root)),
    ["-p", fileURLToPath(new URL("tsconfig.json", dir))],
    { stdio: "pipe" },
  );
});

test("every vector file is checked", async () => {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
  const check = await readFile(new URL("check.ts", dir), "utf8");
  for (const file of files)
    if (file !== "tsconfig.json")
      assert.ok(check.includes(`"./${file}"`), `${file} is not in check.ts`);
});

test("quotes and info carry the contract's literals", async () => {
  const info = (await load("info")).body;
  assert.equal(info.stack, "hash-based");
  assert.equal(info.envelopeFormat, ENVELOPE_FORMAT);
  assert.deepEqual(info.sizeClasses, [...SIZE_CLASSES]);
  assert.deepEqual(info.operations, [...OPERATIONS]);
  assert.equal(info.memos.bytes, MEMO_BYTES);
  assert.ok(info.maxBodyBytes >= Math.ceil((SIZE_CLASSES[1] + 16) / 3) * 4);
  for (const position of info.positions) {
    keys(position, ["id", "token", "mode", "symbol", "decimals"]);
    assert.equal(
      BigInt(position.id),
      BigInt(position.token) | (BigInt(position.mode) << 160n),
    );
  }
  for (const name of ["withdraw", "transfer", "consolidate"]) {
    const exchange = await load(`quote-${name}`);
    keys(
      exchange.request.body,
      ["operation", "feePosition"],
      ["timeoutSeconds"],
    );
    checkQuote(exchange.body);
    assert.equal(exchange.body.operation, name);
    assert.equal(exchange.body.relayer, info.relayer);
    assert.equal(exchange.body.submissionKey, info.submissionKey);
  }
  for (const name of [
    "quote-refused-fee-asset",
    "submit-refused-envelope-version",
    "archive-refused",
  ])
    assert.equal((await load(name)).body.error, "unsupported_format");
  assert.equal(
    (await load("quote-refused-operation")).body.error,
    "unsupported_operation",
  );
});

test("submissions frame into their size class with checked memos", async () => {
  for (const name of [
    "withdraw",
    "pending-payment",
    "direct-payment",
    "consolidate",
  ]) {
    const vector: SubmissionVector = await load(`submission-${name}`);
    keys(vector, ["class", "submission", "attachments"]);
    keys(vector.submission, ["quote", "request"]);
    keys(vector.submission.request, ["quoteId", "attachments", "actions"]);
    const { quote, request } = vector.submission;
    checkQuote(quote);
    assert.equal(request.quoteId, quote.id);
    assert.equal(vector.class, quote.sizeClass);
    assert.deepEqual(
      request.attachments,
      vector.attachments.map((a) => fromBase64(a).length),
    );
    assert.deepEqual(
      request.actions.map((a) => a.kind),
      quote.operation === "consolidate"
        ? ["transact", "consolidate"]
        : ["transact"],
    );
    const used = new Set<number>();
    for (const action of request.actions) {
      checkAction(action, quote);
      for (const index of [action.proof, action.memo]) {
        assert.ok(!used.has(index));
        used.add(index);
      }
      assert.ok(
        fromBase64(vector.attachments[action.proof]).length <= MAX_PROOF_BYTES,
      );
      const memo = fromBase64(vector.attachments[action.memo]);
      assert.equal(memo.length, MEMO_BYTES);
      assert.equal(memo[0], MEMO_FORMAT);
      assert.equal(keccak256(memo), action.memoHash);
    }
    assert.equal(used.size, vector.attachments.length);
    assert.equal(frame(vector).length, vector.class);
  }
});

test("the sealed vector opens to its submission's frame", async () => {
  const sealed: SealedVector = await load("submit-withdraw");
  const { quote, envelope } = sealed.request.body!;
  keys(envelope, ["version", "suite", "kemCiphertext", "nonce", "ciphertext"]);
  assert.equal(envelope.version, ENVELOPE_FORMAT);
  assert.equal(envelope.suite, 2);
  const plain: SubmissionVector = await load(sealed.vector.plaintext);
  assert.deepEqual(quote, plain.submission.quote);
  const idHash = Buffer.from(
    sha256(new TextEncoder().encode(`seal.relay-intent-id:${quote.id}`)),
  ).toString("hex");
  const aad = `seal.relay-intent:${idHash}:${quote.chainId}:${quote.pool.toLowerCase()}`;
  assert.equal(sealed.vector.aad, aad);
  const key = new XWingKey(
    Buffer.from(sealed.vector.submissionSeed.slice(2), "hex"),
    "submission",
  );
  assert.equal(
    "0x" + Buffer.from(key.publicKey).toString("hex"),
    quote.submissionKey,
  );
  const kem = Buffer.from(envelope.kemCiphertext.slice(2), "hex");
  const shared = await key.decapsulate(kem);
  assert.ok(shared);
  const symmetric = hkdf(
    sha256,
    shared,
    Buffer.concat([kem, key.publicKey]),
    new TextEncoder().encode("seal.xwing.relay-key"),
    32,
  );
  const opened = chacha20poly1305(
    symmetric,
    Buffer.from(envelope.nonce.slice(2), "hex"),
    new TextEncoder().encode(aad),
  ).decrypt(fromBase64(envelope.ciphertext));
  assert.deepEqual(opened, frame(plain));
  key.close();
});

test("memos and history keep their shapes", async () => {
  const put = await load("memo-put");
  const memo = fromBase64(put.request.bodyBase64);
  assert.equal(put.request.path, `/memos/${keccak256(memo)}`);
  keys(put.body, ["memoHash", "backed", "expiresAt"]);
  assert.equal(put.body.backed, false);
  assert.equal((await load("memo-put-backed")).body.expiresAt, null);
  assert.equal((await load("memo-put-mismatch")).body.error, "memo_mismatch");
  const get = await load("memo-get");
  assert.equal(keccak256(fromBase64(get.bodyBase64)), keccak256(memo));
  assert.equal((await load("memo-get-missing")).status, 404);
  const feed = (await load("memo-feed")).body;
  keys(feed, ["entries", "next", "hasMore", "head"]);
  for (const entry of feed.entries) {
    keys(entry, ["sequence", "memoHash", "block", "memo"]);
    assert.equal(keccak256(fromBase64(entry.memo)), entry.memoHash);
  }
  const history = (await load("history-logs")).body;
  keys(history, [
    "fromBlock",
    "through",
    "hash",
    "logs",
    "next",
    "chainId",
    "pool",
  ]);
  for (const log of history.logs) {
    keys(log, [
      "block",
      "blockHash",
      "time",
      "transactionHash",
      "transactionIndex",
      "index",
      "topics",
      "data",
    ]);
    assert.ok(log.topics.every(isWord));
  }
});

test("RFQ quotes bind their trade hash and legs carry canonical values", async () => {
  const makers = (await load("rfq-makers")).body;
  keys(makers, ["makers"]);
  for (const maker of makers.makers) {
    keys(maker, [
      "id",
      "pairs",
      "minShares",
      "maxShares",
      "quoteSeconds",
      "deadlineSeconds",
    ]);
    for (const pair of maker.pairs) {
      keys(pair, ["sellPosition", "buyPosition"]);
      assert.ok(isWord(pair.sellPosition) && isWord(pair.buyPosition));
    }
  }
  const exchange = await load("rfq-quote");
  const quote = exchange.body;
  keys(exchange.request.body, [
    "sellPosition",
    "buyPosition",
    "sellShares",
    "takerPrecommitment",
  ]);
  keys(quote, [
    "quoteId",
    "maker",
    "adapter",
    "chainId",
    "sellPosition",
    "buyPosition",
    "sellShares",
    "buyShares",
    "makerPrecommitment",
    "nonce",
    "deadline",
    "validUntil",
    "makerNote",
    "takerNote",
    "tradeHash",
  ]);
  assert.match(quote.quoteId, /^[0-9a-f]{64}$/);
  assert.ok(isAddress(quote.adapter));
  for (const field of ["sellShares", "buyShares", "deadline", "validUntil"])
    assert.ok(isDecimal(quote[field]), field);
  const tradeHash = keccak256(
    AbiCoder.defaultAbiCoder().encode(
      [
        "bytes32",
        "uint256",
        "address",
        "bytes32",
        "bytes32",
        "uint64",
        "bytes32",
      ],
      [
        keccak256(toUtf8Bytes("pq3.rfq")),
        quote.chainId,
        quote.adapter,
        quote.makerNote,
        quote.takerNote,
        quote.deadline,
        quote.nonce,
      ],
    ),
  );
  assert.equal(quote.tradeHash, tradeHash);
  const checkLeg = (leg: Record<string, unknown>) => {
    keys(leg, ["proof", "pv", "relayer", "fee", "memoHash", "hint"]);
    const pv = leg.pv as string[];
    assert.equal(pv.length, TRANSACT_VALUES);
    assert.ok(pv.every((v) => isDecimal(v) && Number(v) < P));
    assert.ok((leg.proof as string).length <= 2 + 2 * MAX_PROOF_BYTES);
  };
  const accept = await load("rfq-accept");
  keys(accept.request.body, ["quoteId", "leg"]);
  assert.equal(accept.request.body.quoteId, quote.quoteId);
  checkLeg(accept.request.body.leg);
  assert.equal(accept.status, 202);
  assert.deepEqual(accept.body, { tradeHash, state: "proving" });
  const settled = (await load("rfq-trade-settled")).body;
  keys(settled, ["tradeHash", "state", "transactionHash", "makerLeg", "terms"]);
  assert.equal(settled.state, "settled");
  checkLeg(settled.makerLeg);
  assert.deepEqual(settled.terms, {
    makerNote: quote.makerNote,
    takerNote: quote.takerNote,
    deadline: quote.deadline,
    nonce: quote.nonce,
  });
  const refused = (await load("rfq-trade-refused")).body;
  assert.equal(refused.state, "refused");
  assert.equal(refused.reason, "price_moved");
  assert.equal((await load("rfq-accept-refused")).body.error, "price_moved");
  const unavailable = await load("rfq-unavailable");
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.error, "rfq_unavailable");
  const mailbox = await load("rfq-refused-mailbox");
  assert.equal(mailbox.status, 410);
  assert.equal(mailbox.body.error, "unsupported_format");
});

test("intents, their book and swap quotes keep their shapes", async () => {
  const intent = (await load("intent-submit")).request.body;
  keys(intent, ["terms", "proof", "pv", "memoHash", "hint"]);
  keys(intent.terms, [
    "sellPosition",
    "sellShares",
    "buyPosition",
    "startAmount",
    "endAmount",
    "auctionStart",
    "auctionEnd",
    "expiresAt",
    "receivePrecommitment",
    "nonce",
  ]);
  for (const key of [
    "sellPosition",
    "buyPosition",
    "receivePrecommitment",
    "nonce",
  ])
    assert.ok(isWord(intent.terms[key]), key);
  for (const key of [
    "sellShares",
    "startAmount",
    "endAmount",
    "auctionStart",
    "auctionEnd",
    "expiresAt",
  ])
    assert.ok(isDecimal(intent.terms[key]), key);
  assert.equal(intent.pv.length, TRANSACT_VALUES);
  assert.ok(intent.pv.every((v: string) => isDecimal(v) && Number(v) < P));
  assert.ok(isWord(intent.memoHash) && isWord(intent.hint));
  const listed = (await load("intent-submit")).body;
  keys(listed, ["id", "status", "expiresAt"]);
  assert.equal(listed.status, "open");
  assert.equal(listed.expiresAt, intent.terms.expiresAt);
  const book = (await load("intent-book")).body;
  keys(book, ["chainId", "adapter", "publicUrl", "intents", "next"]);
  for (const row of book.intents)
    keys(row, ["sequence", "id", "expiresAt", "intent"]);
  const filled = (await load("intent-status-filled")).body;
  keys(filled, ["id", "status", "expiresAt", "intent"], ["fill"]);
  keys(filled.fill, ["transactionHash", "credit", "shares", "commitment"]);
  const cancelled = await load("intent-cancel");
  keys(cancelled.request.body, ["id"]);
  assert.equal(cancelled.body.status, "cancelled");
  const open = (await load("intent-cancel-open")).body;
  assert.deepEqual(open, { error: "intent_open", reason: "spend_a_note" });
  for (const name of [
    "intent-submit-refused-proof-signals",
    "intent-cancel-refused-signed-terms",
  ])
    assert.equal((await load(name)).body.error, "unsupported_format");
  const quote = (await load("intent-quote")).body;
  keys(quote, [
    "sellPosition",
    "buyPosition",
    "sellShares",
    "sellAmount",
    "buyAmount",
    "networkCost",
    "feeBps",
    "startAmount",
    "endAmount",
    "auctionStart",
    "auctionEnd",
    "expiresAt",
    "adapter",
    "solver",
    "block",
  ]);
  assert.ok(isAddress(quote.adapter) && isAddress(quote.solver));
  assert.ok(BigInt(quote.startAmount) >= BigInt(quote.endAmount));
  assert.equal(typeof quote.feeBps, "number");
});
