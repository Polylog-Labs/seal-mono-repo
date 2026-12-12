// SPDX-License-Identifier: MIT
// The memo formats (docs/SPEC.md §4.13) against seal-pool-mono's published X-Wing vectors
// (vectors/xwing-vectors.json, a subset of seal-pool-mono@f5e718a
// docs/public/spec/seal-xwing-vectors.json): the draft's key vectors, the account keys of the vector
// words, every hybrid envelope byte for byte, the rejected envelopes; then a whole memo for this
// pool, and a recovery hint the words rebuild.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import {
  CIPHERTEXT_BYTES,
  ENVELOPE_BYTES,
  MEMO_BYTES,
  OPS,
  PLAINTEXT_BYTES,
  PUBLIC_KEY_BYTES,
  ROLE_DIRECT,
  SUITE,
  accountKeys,
  actionHint,
  memoOf,
  notePlaintext,
  openActionHint,
  openEnvelope,
  readNote,
  rootSeed,
  scopeOf,
  sealEnvelope,
  viewingKeyPair,
  word,
  xwingSeed,
} from "../src/memo.ts";

const here = new URL(".", import.meta.url);
const V = JSON.parse(readFileSync(new URL("../vectors/xwing-vectors.json", here), "utf8"));
const hex = (s: string) => hexToBytes(s.startsWith("0x") ? s.slice(2) : s);

test("sizes are seal-pool-mono's and seal-client's", () => {
  assert.equal(SUITE, V.suite.id);
  assert.equal(CIPHERTEXT_BYTES, V.suite.ctBytes);
  assert.equal(PUBLIC_KEY_BYTES, V.suite.ekBytes);
  assert.equal(ENVELOPE_BYTES, V.suite.hybridEnvelopeBytes);
  assert.equal(PLAINTEXT_BYTES, V.suite.plaintextBytes);
  const rs = readFileSync(new URL("../../../crates/seal-client/src/memo.rs", here), "utf8");
  const m = /pub const MEMO_BYTES: usize = (\d+);/.exec(rs);
  assert.ok(m, "MEMO_BYTES");
  assert.equal(Number(m[1]), MEMO_BYTES);
  assert.equal(MEMO_BYTES, 1502);
});

test("X-Wing: the draft's vectors", () => {
  for (const v of V.xwing.vectors) {
    const { publicKey, secretKey } = xwing.keygen(hex(v.seed));
    assert.equal(bytesToHex(publicKey), v.pk);
    const { cipherText, sharedSecret } = xwing.encapsulate(publicKey, hex(v.eseed));
    assert.equal(bytesToHex(cipherText), v.ct);
    assert.equal(bytesToHex(sharedSecret), v.ss);
    assert.equal(bytesToHex(xwing.decapsulate(cipherText, secretKey)), v.ss);
  }
});

test("the memo writer enforces the published receiver key checks", () => {
  const vectors = JSON.parse(
    readFileSync(new URL("../../../docs/public/spec/seal-xwing-vectors.json", here), "utf8"),
  );
  const rejected = vectors.xwing.rejectedKeys;
  assert.ok(rejected.length > 20);
  for (const { name, ek } of rejected) {
    assert.throws(
      () => sealEnvelope(hex(ek), new Uint8Array(PLAINTEXT_BYTES), new Uint8Array(64), new Uint8Array(12)),
      name,
    );
  }
});

test("the viewing parent and encapsulation seed have fixed, different sizes", () => {
  for (const length of [0, 31, 33, 64]) {
    assert.throws(() => viewingKeyPair(new Uint8Array(length)), /32 bytes/);
  }
  const recipient = hex(V.xwing.vectors[0].pk);
  for (const length of [0, 32, 63, 65]) {
    assert.throws(() =>
      sealEnvelope(recipient, new Uint8Array(PLAINTEXT_BYTES), new Uint8Array(length), new Uint8Array(12)),
    );
  }
});

test("the words give the account's viewing key", () => {
  const seed = rootSeed(V.keys.phrase);
  assert.equal(bytesToHex(seed), V.keys.rootSeed);
  const { viewingSecret } = accountKeys(seed);
  assert.equal(bytesToHex(viewingSecret), V.keys.account.secret);
  assert.equal(bytesToHex(xwingSeed(viewingSecret, "viewing")), V.keys.account.seed);
  assert.equal(bytesToHex(viewingKeyPair(viewingSecret).publicKey), V.keys.account.ek);
});

test("hybrid envelopes: sealed byte for byte, opened by their receiver", () => {
  for (const v of V.envelopes.hybrid) {
    const ek = hex(v.ek);
    const plaintext = hex(v.plaintext);
    if (v.role === "direct" || v.role === "fee") {
      const o = v.opening;
      const note = {
        scope: BigInt(o.scope),
        position: BigInt(o.position),
        value: BigInt(o.value),
        precommitment: BigInt(o.precommitment),
        salt: BigInt(o.salt),
      };
      const role = v.role === "direct" ? 3 : 2;
      // seal-pool-mono's fee note (role 2) has the role-3 word layout under another role byte.
      const built = notePlaintext(note, hex(v.padding));
      built[0] = role;
      assert.equal(bytesToHex(built), v.plaintext, v.role);
      if (role === 3) assert.deepEqual(readNote(plaintext), note);
    }
    const seed = Buffer.from(v.eseed, "hex");
    const envelope = sealEnvelope(ek, plaintext, seed, hex(v.nonce));
    assert.equal(bytesToHex(seed), v.eseed, "the caller retains its seed");
    assert.equal(bytesToHex(envelope), v.envelope, v.role);
    const { publicKey, secretKey } = viewingKeyPair(hex(v.viewingSecret));
    assert.equal(bytesToHex(publicKey), v.ek);
    const opened = openEnvelope(publicKey, secretKey, envelope);
    assert.ok(opened, v.role);
    assert.equal(bytesToHex(opened), v.plaintext);
  }
});

test("rejected envelopes do not open, or carry no note of this pool", () => {
  for (const v of V.envelopes.rejected) {
    const { publicKey, secretKey } = viewingKeyPair(hex(v.viewingSecret));
    const opened = openEnvelope(publicKey, secretKey, hex(v.envelope));
    if (v.reason === "role") assert.equal(readNote(opened!), undefined, v.name);
    else if (v.reason !== "field") assert.equal(opened, undefined, v.name);
  }
});

/** A transfer on this pool: the sender seals Bob's note to Bob and hints its own change. */
test("a memo: Bob opens the envelope, the sender's words open the hint", () => {
  const chainId = 31337n;
  const pool = "0x00000000000000000000000000000000000000a1";
  // The sender: the vector account. Bob: the account's first receive address keys.
  const sender = accountKeys(rootSeed(V.keys.phrase));
  const bob = viewingKeyPair(hexToBytes("b4bb9c80c986250633f9e933a82a6b329325b89389b10d0f1895d744d11d8dd7"));
  const note = {
    scope: scopeOf(chainId, pool),
    position: 0xc0ffeen | (1n << 160n), // token | mode << 160
    value: 300n * 10n ** 18n,
    precommitment: 0x1234n,
    salt: 0n,
  };
  const padding = new Uint8Array(PLAINTEXT_BYTES - 161).fill(7);
  const envelope = sealEnvelope(
    bob.publicKey,
    notePlaintext(note, padding),
    new Uint8Array(64).fill(1),
    new Uint8Array(12).fill(2),
  );
  const nf0 = word(0x77n);
  const cmOut = [word(0xaaaan), word(0xbbbbn)];
  const change = 700n * 10n ** 18n;
  const hint = actionHint(sender.recoveryKey, chainId, pool, nf0, cmOut, "transfer", change, note.value);
  const { memo, memoHash, hint: publishedHint } = memoOf(envelope, hint);
  assert.equal(memo.length, MEMO_BYTES);
  assert.equal(bytesToHex(memoHash), bytesToHex(keccak_256(memo)));

  assert.deepEqual(memo, envelope);
  assert.deepEqual(publishedHint, hint);
  assert.deepEqual(readNote(openEnvelope(bob.publicKey, bob.secretKey, memo)!), note);
  const self = viewingKeyPair(sender.viewingSecret);
  assert.equal(openEnvelope(self.publicKey, self.secretKey, memo), undefined);

  // Rebuilt from the words alone: R, then the hint of the action's first nullifier and outputs.
  const again = accountKeys(rootSeed(V.keys.phrase));
  assert.deepEqual(openActionHint(again.recoveryKey, chainId, pool, nf0, cmOut, publishedHint), {
    op: "transfer",
    a: change,
    b: note.value,
  });
  // Another action, pool or key does not open it.
  assert.equal(openActionHint(again.recoveryKey, chainId, pool, word(0x78n), cmOut, publishedHint), undefined);
  assert.equal(openActionHint(again.recoveryKey, chainId, pool, nf0, [cmOut[1], cmOut[0]], publishedHint), undefined);
  assert.equal(openActionHint(again.recoveryKey, 1n, pool, nf0, cmOut, publishedHint), undefined);
  assert.equal(openActionHint(again.viewingSecret, chainId, pool, nf0, cmOut, publishedHint), undefined);
});

/** Every operation's hint as seal-core seals it (seal/crates/core/testdata/sdk-vectors.json,
 * `seal-stark gen-sdk-vectors`): sealed byte for byte here, and opened to the same values. */
test("action hints: seal-core's vectors", () => {
  const S = JSON.parse(readFileSync(new URL("../../../crates/seal-core/testdata/sdk-vectors.json", here), "utf8"));
  assert.ok(S.actionHint.length > 0);
  const names = new Map(Object.entries(OPS).map(([k, v]) => [v, k as keyof typeof OPS]));
  for (const v of S.actionHint) {
    const { recoveryKey } = accountKeys(rootSeed(v.words));
    const outputs = v.outputs.map(hex);
    const op = names.get(v.op)!;
    assert.ok(op, `op ${v.op}`);
    const args = [recoveryKey, BigInt(v.chainId), v.pool, hex(v.nf0), outputs] as const;
    assert.equal(`0x${bytesToHex(actionHint(...args, op, BigInt(v.a), BigInt(v.b)))}`, v.hint, `${op} sealed`);
    assert.deepEqual(openActionHint(...args, hex(v.hint)), {
      op: names.get(v.opened.op),
      a: BigInt(v.opened.a),
      b: BigInt(v.opened.b),
    });
  }
});

test("a pending note's plaintext carries its refund key and rho (role 5), as the SDK's", () => {
  const pending = {
    refundPk: "0x000000010000000200000003000000040000000500000006000000077effffff",
    rho: [10, 11, 12, 13, 14, 15, 0x7f000000],
  };
  const note = {
    scope: 0x11n,
    position: 0x22n,
    value: 0x33n,
    precommitment: 0x44n,
    salt: 0n,
    pending,
  };
  const plaintext = notePlaintext(note, new Uint8Array(132).fill(7));
  assert.equal(
    bytesToHex(plaintext),
    "05" +
      ["11", "22", "33", "44"].map((b) => "00".repeat(31) + b).join("") +
      "000000010000000200000003000000040000000500000006000000077effffff" +
      "0000000a0000000b0000000c0000000d0000000e0000000f7f000000" +
      "07".repeat(132),
  );
  assert.deepEqual(readNote(plaintext), note);
  const big = Uint8Array.from(plaintext);
  big.set([0x7f, 0, 0, 1], 161);
  assert.equal(readNote(big), undefined);
});

// Role 6, a direct payment carrying the blind its sender drew: the plaintexts of
// docs/public/spec/seal-address-vectors.json, which the SDK writes and seal-cli reads too.
const A = JSON.parse(
  readFileSync(new URL("../../../docs/public/spec/seal-address-vectors.json", here), "utf8"),
);

test("direct payments carry their blind (role 6)", () => {
  assert.ok(A.directPayments.length > 0);
  for (const d of A.directPayments) {
    assert.equal(scopeOf(BigInt(d.chainId), d.pool), BigInt(d.scope));
    const note = {
      scope: BigInt(d.scope),
      position: BigInt(d.position),
      value: BigInt(d.shares),
      precommitment: BigInt(d.precommitment),
      salt: 0n,
      blind: d.blind,
    };
    const plaintext = notePlaintext(note, new Uint8Array(164).fill(7));
    assert.equal(bytesToHex(plaintext), d.plaintext);
    assert.equal(plaintext[0], ROLE_DIRECT);
    assert.deepEqual(readNote(hexToBytes(d.plaintext)), note);
  }
  for (const r of A.rejectedDirectPlaintexts)
    assert.equal(readNote(hexToBytes(r.plaintext)), undefined, r.name);
  assert.throws(() =>
    notePlaintext(
      {
        scope: 1n,
        position: 2n,
        value: 3n,
        precommitment: 4n,
        salt: 0n,
        blind: [0x7f000001, 0, 0, 0, 0, 0, 0],
      },
      new Uint8Array(164),
    ),
  );
});
