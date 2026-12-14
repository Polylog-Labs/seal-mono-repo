// SPDX-License-Identifier: MIT
// clients/memo's test (clients/memo/test/memo.test.ts), run against the SDK's merged copy of the
// memo formats: the same vectors, byte for byte. The X-Wing vectors
// (clients/memo/vectors/xwing-vectors.json, a subset of seal-pool-mono@f5e718a
// docs/public/spec/seal-xwing-vectors.json): the draft's key vectors, the account keys of the vector
// words, every hybrid envelope byte for byte, the rejected envelopes; then a whole memo for this
// pool, and a recovery hint the words rebuild.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { REPOSITORY } from "./testProver.js";
import {
  CIPHERTEXT_BYTES,
  DEPOSIT_NONCE_BYTES,
  ENVELOPE_BYTES,
  HINT_BYTES,
  MEMO_BYTES,
  OPS,
  PLAINTEXT_BYTES,
  PUBLIC_KEY_BYTES,
  SUITE,
  accountKeys,
  actionHint,
  depositHint,
  memoOf,
  notePlaintext,
  ROLE_NOTE,
  ROLE_PENDING,
  openActionHint,
  openDepositHint,
  openEnvelope,
  openNoteMemo,
  sealNoteMemo,
  randomBlind,
  readNote,
  rootSeed,
  scopeOf,
  sealEnvelope,
  viewingKeyPair,
  word,
  xwingSeed,
} from "./memo.js";

const here = new URL(`file://${REPOSITORY}clients/memo/test/`);
const V = JSON.parse(
  readFileSync(new URL("../vectors/xwing-vectors.json", here), "utf8"),
);
const hex = (s: string) => hexToBytes(s.startsWith("0x") ? s.slice(2) : s);

test("a blind drops the high bit and redraws words outside the field", () => {
  // Each buffer is seven big-endian words. Reject p, p with its high bit
  // set, and the largest 31-bit integer. Retain p - 1 in either encoding.
  const draws = [
    "7f000001ff000001ffffffff7f000000ff0000008000000101020304",
    "00000000000000020000000300000004000000050000000600000007",
  ];
  const blind = randomBlind((length) => {
    assert.equal(length, 28);
    const draw = draws.shift();
    assert.ok(draw);
    return hex(draw);
  });
  assert.deepEqual(blind, [0x7f000000, 0x7f000000, 1, 0x01020304, 0, 2, 3]);
  assert.equal(draws.length, 0);
});

test("sizes are seal-pool-mono's and seal-client's", () => {
  assert.equal(SUITE, V.suite.id);
  assert.equal(CIPHERTEXT_BYTES, V.suite.ctBytes);
  assert.equal(PUBLIC_KEY_BYTES, V.suite.ekBytes);
  assert.equal(ENVELOPE_BYTES, V.suite.hybridEnvelopeBytes);
  assert.equal(PLAINTEXT_BYTES, V.suite.plaintextBytes);
  const rs = readFileSync(
    new URL("../../../crates/seal-client/src/memo.rs", here),
    "utf8",
  );
  const m = /pub const MEMO_BYTES: usize = (\d+);/.exec(rs);
  assert.ok(m, "MEMO_BYTES");
  assert.equal(Number(m[1]), MEMO_BYTES);
  assert.equal(MEMO_BYTES, 1502);
});

test("X-Wing: the draft's vectors", () => {
  for (const v of V.xwing.vectors) {
    const { publicKey, secretKey } = xwing.keygen(hex(v.seed));
    assert.equal(bytesToHex(publicKey), v.pk);
    const { cipherText, sharedSecret } = xwing.encapsulate(
      publicKey,
      hex(v.eseed),
    );
    assert.equal(bytesToHex(cipherText), v.ct);
    assert.equal(bytesToHex(sharedSecret), v.ss);
    assert.equal(bytesToHex(xwing.decapsulate(cipherText, secretKey)), v.ss);
  }
});

test("the memo writer enforces the published receiver key checks", () => {
  const vectors = JSON.parse(
    readFileSync(
      new URL("../../../docs/public/spec/seal-xwing-vectors.json", here),
      "utf8",
    ),
  );
  const rejected = vectors.xwing.rejectedKeys;
  assert.ok(rejected.length > 20);
  for (const { name, ek } of rejected) {
    assert.throws(
      () =>
        sealEnvelope(
          hex(ek),
          new Uint8Array(PLAINTEXT_BYTES),
          new Uint8Array(64),
          new Uint8Array(12),
        ),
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
      sealEnvelope(
        recipient,
        new Uint8Array(PLAINTEXT_BYTES),
        new Uint8Array(length),
        new Uint8Array(12),
      ),
    );
  }
});

test("the words give the account's viewing key", () => {
  const seed = rootSeed(V.keys.phrase);
  assert.equal(bytesToHex(seed), V.keys.rootSeed);
  const { viewingSecret } = accountKeys(seed);
  assert.equal(bytesToHex(viewingSecret), V.keys.account.secret);
  assert.equal(
    bytesToHex(xwingSeed(viewingSecret, "viewing")),
    V.keys.account.seed,
  );
  assert.equal(
    bytesToHex(viewingKeyPair(viewingSecret).publicKey),
    V.keys.account.ek,
  );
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
  const bob = viewingKeyPair(
    hexToBytes(
      "b4bb9c80c986250633f9e933a82a6b329325b89389b10d0f1895d744d11d8dd7",
    ),
  );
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
  const hint = actionHint(
    sender.recoveryKey,
    chainId,
    pool,
    nf0,
    cmOut,
    "transfer",
    change,
    note.value,
  );
  const { memo, memoHash, hint: publishedHint } = memoOf(envelope, hint);
  assert.equal(memo.length, MEMO_BYTES);
  assert.equal(bytesToHex(memoHash), bytesToHex(keccak_256(memo)));

  assert.deepEqual(memo, envelope);
  assert.deepEqual(publishedHint, hint);
  assert.deepEqual(
    readNote(openEnvelope(bob.publicKey, bob.secretKey, memo)!),
    note,
  );
  const self = viewingKeyPair(sender.viewingSecret);
  assert.equal(openEnvelope(self.publicKey, self.secretKey, memo), undefined);

  // Rebuilt from the words alone: R, then the hint of the action's first nullifier and outputs.
  const again = accountKeys(rootSeed(V.keys.phrase));
  assert.deepEqual(
    openActionHint(again.recoveryKey, chainId, pool, nf0, cmOut, publishedHint),
    {
      op: "transfer",
      a: change,
      b: note.value,
    },
  );
  // Another action, pool or key does not open it.
  assert.equal(
    openActionHint(
      again.recoveryKey,
      chainId,
      pool,
      word(0x78n),
      cmOut,
      publishedHint,
    ),
    undefined,
  );
  assert.equal(
    openActionHint(
      again.recoveryKey,
      chainId,
      pool,
      nf0,
      [cmOut[1], cmOut[0]],
      publishedHint,
    ),
    undefined,
  );
  assert.equal(
    openActionHint(again.recoveryKey, 1n, pool, nf0, cmOut, publishedHint),
    undefined,
  );
  assert.equal(
    openActionHint(
      again.viewingSecret,
      chainId,
      pool,
      nf0,
      cmOut,
      publishedHint,
    ),
    undefined,
  );
});

test("a deposit hint binds a fixed-width nonce to one account, chain and pool", () => {
  const key = new Uint8Array(32).fill(1);
  const pool = "0x00000000000000000000000000000000000000a1";
  const otherPool = "0x00000000000000000000000000000000000000a2";
  const nonce = new Uint8Array(DEPOSIT_NONCE_BYTES).fill(3);
  const hint = depositHint(key, 1n, pool, nonce);
  assert.deepEqual(openDepositHint(key, 1n, pool, hint), nonce);
  assert.equal(openDepositHint(key, 1n, otherPool, hint), undefined);
  assert.equal(openDepositHint(key, 11155111n, pool, hint), undefined);
  assert.equal(openDepositHint(new Uint8Array(32), 1n, pool, hint), undefined);
  assert.equal(openDepositHint(key, 1n, pool, hint.slice(0, -2)), undefined);
  for (const size of [DEPOSIT_NONCE_BYTES - 1, DEPOSIT_NONCE_BYTES + 1]) {
    assert.throws(
      () => depositHint(key, 1n, pool, new Uint8Array(size)),
      /deposit nonce size/,
    );
  }
});

test("both values fit in 26 hint bytes and only a direct payment can omit the second", () => {
  const outputs = [word(5n), word(6n), word(7n)];
  const args = [
    new Uint8Array(32).fill(1),
    1n,
    "0x00000000000000000000000000000000000000a1",
    word(4n),
    outputs,
  ] as const;
  // Each length gets four bits. The two values share 26 bytes.
  const a = (1n << 120n) - 1n;
  const b = (1n << 88n) - 1n;
  for (const op of ["transfer", "direct"] as const) {
    const hint = actionHint(...args, op, a, b);
    assert.deepEqual(openActionHint(...args, hint), { op, a, b });
    assert.throws(() => actionHint(...args, op, a + 1n), RangeError);
  }
  assert.throws(() => actionHint(...args, "transfer", a, b + 1n), RangeError);
  assert.throws(() => actionHint(...args, "transfer", 0n, a + 1n), RangeError);
  assert.throws(() => actionHint(...args, "direct", a, -1n), RangeError);
  const direct = actionHint(...args, "direct", a, b + 1n);
  assert.deepEqual(openActionHint(...args, direct), { op: "direct", a, b: 0n });
});

test("memo construction requires both the full envelope and the fixed-size hint", () => {
  const envelope = new Uint8Array(ENVELOPE_BYTES);
  const hint = new Uint8Array(HINT_BYTES);
  for (const delta of [-1, 1]) {
    assert.throws(() => memoOf(new Uint8Array(ENVELOPE_BYTES + delta), hint), /memo parts/);
    assert.throws(() => memoOf(envelope, new Uint8Array(HINT_BYTES + delta)), /memo parts/);
  }
});

/** Every operation's hint as seal-core seals it (seal/crates/core/testdata/sdk-vectors.json,
 * `seal gen-sdk-vectors`): sealed byte for byte here, and opened to the same values. */
test("action hints: seal-core's vectors", () => {
  const S = JSON.parse(
    readFileSync(
      new URL("../../../crates/seal-core/testdata/sdk-vectors.json", here),
      "utf8",
    ),
  );
  assert.ok(S.actionHint.length > 0);
  const names = new Map(
    Object.entries(OPS).map(([k, v]) => [v, k as keyof typeof OPS]),
  );
  for (const v of S.actionHint) {
    const { recoveryKey } = accountKeys(rootSeed(v.words));
    const outputs = v.outputs.map(hex);
    const op = names.get(v.op)!;
    assert.ok(op, `op ${v.op}`);
    const args = [
      recoveryKey,
      BigInt(v.chainId),
      v.pool,
      hex(v.nf0),
      outputs,
    ] as const;
    assert.equal(
      `0x${bytesToHex(actionHint(...args, op, BigInt(v.a), BigInt(v.b)))}`,
      v.hint,
      `${op} sealed`,
    );
    assert.deepEqual(openActionHint(...args, hex(v.hint)), {
      op: names.get(v.opened.op),
      a: BigInt(v.opened.a),
      b: BigInt(v.opened.b),
    });
  }
});

/** The role-5 plaintext of one pending note, byte for byte: seal-cli's `memo` tests check the same
 * bytes. */
const PENDING_PLAINTEXT =
  "05" +
  "00".repeat(31) +
  "11" + // scope
  "00".repeat(31) +
  "22" + // position
  "00".repeat(31) +
  "33" + // value
  "00".repeat(31) +
  "44" + // precommitment
  "000000010000000200000003000000040000000500000006000000077effffff" + // refundPk
  "0000000a0000000b0000000c0000000d0000000e0000000f7f000000" + // rho
  "07".repeat(132);

test("a pending note's memo carries its refund key and rho (role 5)", () => {
  const pending = {
    refundPk:
      "0x000000010000000200000003000000040000000500000006000000077effffff",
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
  assert.equal(bytesToHex(plaintext), PENDING_PLAINTEXT);
  assert.deepEqual(readNote(plaintext), note);
  for (const length of [131, 133]) {
    assert.throws(() => notePlaintext(note, new Uint8Array(length)), /padding size/);
  }
  for (const refundPk of [pending.refundPk.slice(0, -2), pending.refundPk + "00"]) {
    assert.throws(
      () => notePlaintext({ ...note, pending: { ...pending, refundPk } }, new Uint8Array(132)),
      /refundPk must be 32 bytes/,
    );
  }
  // A limb at or above the modulus is no field element: the memo carries no note.
  const big = Uint8Array.from(plaintext);
  big.set([0x7f, 0, 0, 1], 161);
  assert.equal(readNote(big), undefined);
  const rawPk = Uint8Array.from(plaintext);
  rawPk.set([0xff, 0xff, 0xff, 0xff], 129);
  assert.equal(readNote(rawPk)?.pending?.refundPk, "0xffffffff" + pending.refundPk.slice(10));
  assert.throws(() =>
    notePlaintext(
      { ...note, pending: { ...pending, rho: [1, 2, 3] } },
      new Uint8Array(132),
    ),
  );
  assert.throws(() =>
    notePlaintext(
      { ...note, pending: { ...pending, rho: [0x7f000001, 0, 0, 0, 0, 0, 0] } },
      new Uint8Array(132),
    ),
  );

  // Sealed to Bob's viewing key and opened by it, with the pool's scope.
  const chainId = 31337n;
  const pool = "0x00000000000000000000000000000000000000a1";
  const bob = viewingKeyPair(new Uint8Array(32).fill(5));
  const sent = {
    position: `0x${"00".repeat(31)}22`,
    shares: 5n,
    precommitment: `0x${"00".repeat(31)}44`,
  };
  const memo = sealNoteMemo(bob.publicKey, chainId, pool, {
    ...sent,
    pending,
  });
  assert.deepEqual(openNoteMemo(bob, chainId, pool, memo), {
    ...sent,
    pending,
  });
  assert.equal(
    openEnvelope(bob.publicKey, bob.secretKey, hex(memo))![0],
    ROLE_PENDING,
  );
  // A memo without `pending` stays role 3.
  const plain = sealNoteMemo(bob.publicKey, chainId, pool, sent);
  assert.deepEqual(openNoteMemo(bob, chainId, pool, plain), sent);
  assert.equal(
    openEnvelope(bob.publicKey, bob.secretKey, hex(plain))![0],
    ROLE_NOTE,
  );
});

test("wallet memos only hand native helpers a pool position, uint128 and canonical precommitment", () => {
  const chainId = 1n;
  const pool = "0x00000000000000000000000000000000000000a1";
  const viewing = viewingKeyPair(new Uint8Array(32).fill(6));
  const boundary = {
    position: (1n << 161n) - 1n,
    shares: (1n << 128n) - 1n,
    precommitment: BigInt("0x" + "7f000000".repeat(8)),
  };
  const asNote = (fields: typeof boundary) => ({
    position: "0x" + fields.position.toString(16).padStart(64, "0"),
    shares: fields.shares,
    precommitment: "0x" + fields.precommitment.toString(16).padStart(64, "0"),
  });
  const valid = asNote(boundary);
  const blind = [1, 2, 3, 4, 5, 6, 7];
  const pending = { refundPk: valid.precommitment, rho: blind };
  for (const note of [valid, { ...valid, blind }, { ...valid, pending }]) {
    const memo = sealNoteMemo(viewing.publicKey, chainId, pool, note);
    assert.deepEqual(openNoteMemo(viewing, chainId, pool, memo), note);
  }
  assert.throws(
    () =>
      sealNoteMemo(viewing.publicKey, chainId, pool, {
        ...valid,
        blind,
        pending,
      }),
    /Invalid pool note/,
  );
  for (const fields of [
    { ...boundary, position: 1n << 161n },
    { ...boundary, shares: 1n << 128n },
    ...Array.from({ length: 8 }, (_, i) => ({
      ...boundary,
      precommitment: 0x7f000001n << BigInt(i * 32),
    })),
  ]) {
    // Preserve the generic full-width codec used by the historical vectors.
    const plain = notePlaintext(
      {
        scope: scopeOf(chainId, pool),
        position: fields.position,
        value: fields.shares,
        precommitment: fields.precommitment,
        salt: 0n,
      },
      new Uint8Array(160),
    );
    const bytes = sealEnvelope(
      viewing.publicKey,
      plain,
      new Uint8Array(64),
      new Uint8Array(12),
    );
    assert.equal(openNoteMemo(viewing, chainId, pool, bytes), undefined);
    assert.throws(
      () => sealNoteMemo(viewing.publicKey, chainId, pool, asNote(fields)),
      /Invalid pool note/,
    );
  }
});
