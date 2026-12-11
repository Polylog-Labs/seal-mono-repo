/** Public synthetic interoperability data for the X-Wing formats of docs/protocol/SPEC.md sections
 * 4, 16 and 19. Never use these keys or random bytes with funds. It implements the specification
 * on its own and imports nothing from the SDK, so both implementations are tested against it.
 * Run with --write to regenerate; without it, verify the published bytes.
 */
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { keccak256 } from "ethers";
import {
  CT,
  EK,
  combine,
  decapsulate,
  encapsulate,
  keygen,
  mlKemDecapsulate,
  nodeDecapsulate,
  nodeHasMlKem,
} from "./xwing.ts";

const root = new URL("../../", import.meta.url);
const targets = [
  new URL("seal-pool/packages/sdk/test/fixtures/xwing-vectors.json", root),
  new URL("docs/public/spec/seal-xwing-vectors.json", root),
];
const r =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/** X-Wing with the formats of SPEC.md: the first byte of addresses and hybrid envelopes, and the
 * `suite` of RFQ and relay envelopes. */
const SUITE = 0x02;

type Bytes = Uint8Array;
const utf8 = (text: string): Bytes => Buffer.from(text, "utf8");
const hex = (bytes: Bytes) => Buffer.from(bytes).toString("hex");
const cat = (...parts: Bytes[]): Bytes => Buffer.concat(parts);
const sha256 = (...parts: Bytes[]): Bytes =>
  crypto.createHash("sha256").update(cat(...parts)).digest();
const hmac = (key: Bytes, ...parts: Bytes[]): Bytes =>
  crypto.createHmac("sha256", key).update(cat(...parts)).digest();
const hkdf = (ikm: Bytes, salt: Bytes | string, info: string, n: number): Bytes =>
  Buffer.from(
    crypto.hkdfSync(
      "sha256",
      ikm,
      typeof salt === "string" ? utf8(salt) : salt,
      utf8(info),
      n,
    ),
  );
const be32 = (value: bigint): Bytes =>
  Buffer.from(value.toString(16).padStart(64, "0"), "hex");
const os2ip = (bytes: Bytes) => BigInt(`0x${hex(bytes)}`);
/** Fixed bytes that stand for randomness, one stream per label. */
const fixed = (label: string, n: number): Bytes =>
  hkdf(utf8("seal.xwing-vectors"), "", label, n);
const field = (label: string) => os2ip(fixed(label, 32)) % r;

const aeadSeal = (key: Bytes, nonce: Bytes, plaintext: Bytes, aad: Bytes) => {
  const cipher = crypto.createCipheriv("chacha20-poly1305", key, nonce, {
    authTagLength: 16,
  });
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  return cat(cipher.update(plaintext), cipher.final(), cipher.getAuthTag());
};
const aeadOpen = (key: Bytes, nonce: Bytes, sealed: Bytes, aad: Bytes) => {
  const decipher = crypto.createDecipheriv("chacha20-poly1305", key, nonce, {
    authTagLength: 16,
  });
  decipher.setAAD(aad, { plaintextLength: sealed.length - 16 });
  decipher.setAuthTag(sealed.subarray(-16));
  return cat(decipher.update(sealed.subarray(0, -16)), decipher.final());
};

// ---- X-Wing ------------------------------------------------------------------------------------

const draft = JSON.parse(
  await readFile(new URL("xwing-draft-vectors.json", import.meta.url), "utf8"),
) as { source: string; vectors: Record<string, string>[] };
const bytes = (text: string): Bytes => Buffer.from(text, "hex");
assert.equal(draft.vectors.length, 3);
for (const v of draft.vectors) {
  assert.equal(v.seed, v.sk);
  assert.equal(hex(keygen(bytes(v.seed))), v.pk);
  const sealed = encapsulate(bytes(v.pk), bytes(v.eseed));
  assert.equal(hex(sealed.ct), v.ct);
  assert.equal(hex(sealed.ss), v.ss);
  assert.equal(hex(open(bytes(v.ct), bytes(v.sk))), v.ss);
}

/** Decapsulation by both implementations. */
function open(ct: Bytes, seed: Bytes): Bytes {
  const ss = decapsulate(ct, seed);
  if (nodeHasMlKem) assert.equal(hex(nodeDecapsulate(ct, seed)), hex(ss));
  return ss;
}
/** Sealing and its check: the shared secret opens to itself. */
function seal(ek: Bytes, eseed: Bytes) {
  const sealed = encapsulate(ek, eseed);
  assert.equal(sealed.ct.length, CT);
  return sealed;
}
/** A ciphertext whose X25519 half gives an all-zero result, with the shared secret a receiver gets
 * when it misses that: only the all-zero check stands in the way of opening what it seals. */
function lowOrderCiphertext(to: { ek: Bytes; seed: Bytes }, eseed: Bytes) {
  const ctX = new Uint8Array(32);
  const ct = cat(seal(to.ek, eseed).ct.subarray(0, 1088), ctX);
  const ss = combine(mlKemDecapsulate(ct, to.seed), new Uint8Array(32), ctX, to.ek.subarray(1184));
  return { ct, ss };
}
/** Every implementation rejects these public keys: ML-KEM's modulus check, an X25519 half that is
 * not a canonical field element, and one whose result with any scalar is all zero. */
function checkKey(ek: Bytes) {
  assert.equal(ek.length, EK, "key length");
  const u = os2ip(Uint8Array.from(ek.subarray(1184)).reverse());
  assert.ok(u < 2n ** 255n - 19n, "non-canonical X25519 key");
  seal(ek, fixed("key check", 64));
}

/** X25519 points of small order, canonical and not: any scalar takes them to zero. */
const LOW_ORDER = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];
const topBit = (point: string) => point.slice(0, -2) + (parseInt(point.slice(-2), 16) | 0x80).toString(16);
/** The same points with the top bit set, which X25519 ignores. */
const LOW_ORDER_TOP = LOW_ORDER.map(topBit);
function keyRejections() {
  const good = bytes(draft.vectors[0].pk);
  const coefficient = (value: number) => {
    const key = Buffer.from(good);
    // The first 12-bit coefficient, little-endian.
    key[0] = value & 255;
    key[1] = (key[1] & 0xf0) | (value >> 8);
    return key;
  };
  checkKey(coefficient(3328));
  const cases: [name: string, ek: Bytes][] = [
    ["one byte short", good.subarray(0, -1)],
    ["one byte long", cat(good, Uint8Array.of(0))],
    ["empty", new Uint8Array(0)],
    ["previous 32-byte X25519 key", good.subarray(1184)],
    ["non-canonical pk_M: coefficient 3329", coefficient(3329)],
    ["non-canonical pk_M: coefficient 4095", coefficient(4095)],
    ["non-canonical pk_X: top bit set", cat(good.subarray(0, 1184), bytes(topBit(draft.vectors[0].pk.slice(2368))))],
    ["non-canonical pk_X: 2^255 - 10", cat(good.subarray(0, 1184), bytes(`f6${"ff".repeat(30)}7f`))],
    ...[...LOW_ORDER, ...LOW_ORDER_TOP].map((point): [string, Bytes] => [
      `low-order pk_X ${point.slice(0, 8)}…${point.slice(-2)}`,
      cat(good.subarray(0, 1184), bytes(point)),
    ]),
  ];
  return cases.map(([name, ek]) => {
    assert.throws(() => checkKey(ek), name);
    return { name, ek: hex(ek) };
  });
}
function decapsulationCases() {
  const { sk, ct, ss } = draft.vectors[0];
  const seed = bytes(sk);
  const changed = (at: number, bit = 1) => {
    const copy = Buffer.from(ct, "hex");
    copy[at] ^= bit;
    return copy;
  };
  // Implicit rejection: no error, an unrelated shared secret.
  const unrelated: [string, Bytes, Bytes][] = [
    ["implicit rejection: ct_M changed", changed(0), seed],
    ["ct_X changed", changed(1088), seed],
    ["ct_X top bit flipped", changed(1119, 0x80), seed],
    ["wrong key", bytes(ct), bytes(draft.vectors[1].sk)],
  ];
  const nonMatch: [string, Bytes][] = [...LOW_ORDER, ...LOW_ORDER_TOP].map((point) => [
    `low-order ct_X ${point.slice(0, 8)}…${point.slice(-2)}`,
    cat(bytes(ct).subarray(0, 1088), bytes(point)),
  ]);
  return {
    unrelated: unrelated.map(([name, value, key]) => {
      const secret = open(value, key);
      assert.notEqual(hex(secret), ss);
      return { name, seed: hex(key), ct: hex(value), ss: hex(secret) };
    }),
    nonMatch: nonMatch.map(([name, value]) => {
      assert.throws(() => decapsulate(value, seed), name);
      return { name, seed: sk, ct: hex(value) };
    }),
  };
}
const xwing = { ...draft, rejectedKeys: keyRejections(), decapsulation: decapsulationCases() };

// ---- Keys ---------------------------------------------------------------------------------------

type Use = "viewing" | "rfq" | "submission";
const xwingSeed = (secret: Bytes, use: Use) =>
  hkdf(secret, "seal.xwing", `seal.xwing|${use}`, 32);
function keyPair(secret: Bytes, use: Use) {
  const seed = xwingSeed(secret, use);
  return { secret, use, seed, ek: keygen(seed) };
}
type KeyPair = ReturnType<typeof keyPair>;
const describeKey = ({ secret, use, seed, ek }: KeyPair) => ({
  secret: hex(secret),
  use,
  seed: hex(seed),
  ek: hex(ek),
});

const phrase = `${"abandon ".repeat(23)}art`;
const rootSeed: Bytes = crypto.pbkdf2Sync(phrase, "mnemonic", 2048, 64, "sha512");
const chainId = 11155111;
const pool = "0x00000000000000000000000000000000000000a1";
const adapter = "0x00000000000000000000000000000000000000a2";
const rootKey = (label: string) => hkdf(rootSeed, "seal.root", label, 32);
const addressSeed = rootKey("seal.root|address");
const linkKey = rootKey("seal.root|link");
const recoveryKey = rootKey("seal.root|recovery");
const linkNonce = `a:${hex(be32(field("funding nullifier")))}`;
const rfqId = `0x${hex(fixed("rfq id", 32))}`;

const account = keyPair(rootKey("seal.root|xwing"), "viewing");
const receive = [1, 2].map((index) => ({
  index,
  ...keyPair(hkdf(addressSeed, "seal.address", `xwing/${index}`, 32), "viewing"),
}));
const link = keyPair(
  hkdf(linkKey, "seal.link", `xwing|${chainId}|${pool}|${linkNonce}`, 32),
  "viewing",
);
const reply = keyPair(
  hkdf(
    recoveryKey,
    "seal.secret",
    `seal.secret|rfq.xwing|${chainId}|${pool}|r:${rfqId.slice(2)}|0`,
    32,
  ),
  "rfq",
);
const maker = keyPair(fixed("maker encryption seed", 32), "rfq");
const submission = keyPair(fixed("submission seed", 32), "submission");
const feeViewing = keyPair(fixed("fee viewing seed", 32), "viewing");
const refundRoot = (viewing: Bytes) =>
  hkdf(viewing, "seal.xwing", "seal.xwing|refund", 32);

// ---- Envelopes ----------------------------------------------------------------------------------

const HYBRID = SUITE;
const REFUND = 0x03;
const PLAINTEXT = 321;
const HYBRID_HEADER = 1 + CT + 12 + 32;
const REFUND_HEADER = 1 + 32 + 12 + 2;
const roles = { recipient: 0, refund: 1, fee: 2, direct: 3 } as const;
type Role = keyof typeof roles;
const hash = (envelope: Bytes) => BigInt(keccak256(envelope)) % r;

function plaintextOf(role: number, words: bigint[], padding: Bytes): Bytes {
  const plaintext = cat(Uint8Array.of(role), ...words.map(be32), padding);
  assert.equal(plaintext.length, PLAINTEXT);
  return plaintext;
}
function hybridKeys(ss: Bytes, ct: Bytes, ek: Bytes) {
  const salt = cat(ct, ek);
  return {
    key: hkdf(ss, salt, "seal.xwing.payload-key", 32),
    commitment: hkdf(ss, salt, "seal.xwing.payload-commitment", 32),
  };
}
function sealHybrid(ek: Bytes, eseed: Bytes, nonce: Bytes, plaintext: Bytes) {
  const { ct, ss } = seal(ek, eseed);
  const { key, commitment } = hybridKeys(ss, ct, ek);
  const header = cat(Uint8Array.of(HYBRID), ct, nonce, commitment);
  assert.equal(header.length, HYBRID_HEADER);
  return {
    ct,
    ss,
    key,
    commitment,
    envelope: cat(header, aeadSeal(key, nonce, plaintext, header)),
  };
}
function refundKeys(viewing: Bytes, salt: Bytes) {
  const base = refundRoot(viewing);
  return {
    base,
    key: hkdf(base, salt, "seal.multiasset.refund-key", 32),
    tag: hkdf(base, salt, "seal.multiasset.refund-tag", 2),
  };
}
function sealRefund(viewing: Bytes, salt: Bytes, nonce: Bytes, plaintext: Bytes) {
  const { base, key, tag } = refundKeys(viewing, salt);
  const header = cat(Uint8Array.of(REFUND), salt, nonce, tag);
  assert.equal(header.length, REFUND_HEADER);
  return { base, key, tag, envelope: cat(header, aeadSeal(key, nonce, plaintext, header)) };
}
/** Section 16.4's decoder: the format byte and the exact length select the one method. */
function openEnvelope(viewing: Bytes, envelope: Bytes) {
  const hybrid = envelope[0] === HYBRID && envelope.length === HYBRID_HEADER + PLAINTEXT + 16;
  const refund = envelope[0] === REFUND && envelope.length === 384;
  if (!hybrid && !refund) throw new Error("format");
  const at = hybrid ? HYBRID_HEADER : REFUND_HEADER;
  const header = envelope.subarray(0, at);
  const check = hybrid ? 32 : 2;
  const nonce = envelope.subarray(at - check - 12, at - check);
  let key: Bytes;
  let expected: Bytes;
  if (hybrid) {
    const seed = xwingSeed(viewing, "viewing");
    const ct = envelope.subarray(1, 1 + CT);
    let ss: Bytes;
    try {
      ss = decapsulate(ct, seed);
    } catch {
      throw new Error("non-match"); // an all-zero X25519 result
    }
    ({ key, commitment: expected } = hybridKeys(ss, ct, keygen(seed)));
  } else ({ key, tag: expected } = refundKeys(viewing, envelope.subarray(1, 33)));
  if (!crypto.timingSafeEqual(expected, envelope.subarray(at - check, at)))
    throw new Error("non-match");
  let plaintext: Bytes;
  try {
    plaintext = aeadOpen(key, nonce, envelope.subarray(at), header);
  } catch {
    throw new Error("aead");
  }
  const role = plaintext[0];
  if (role > 3 || (role === roles.refund) !== refund) throw new Error("role");
  const count = role < 2 ? 7 : 5;
  for (let i = 0; i < count; i++)
    if (os2ip(plaintext.subarray(1 + 32 * i, 33 + 32 * i)) >= r) throw new Error("field");
  return plaintext;
}

const scope = field("scope");
const position = BigInt("0x00000000000000000000000000000000000000b1");
const pending = {
  scope,
  position,
  value: 1_000_000_000_000n,
  recipientKeyHash: field("recipient key hash"),
  refundKeyHash: field("refund key hash"),
  rho: field("payment rho"),
  secret: field("payment secret"),
};
const note = {
  scope,
  position,
  value: 2_500_000n,
  precommitment: field("precommitment"),
  salt: field("salt"),
};
const opening = (role: Role) => (role === "recipient" || role === "refund" ? pending : note);
const text = (value: Record<string, bigint>) =>
  Object.fromEntries(Object.entries(value).map(([k, v]) => [k, v.toString()]));

function hybridVector(role: Role, to: KeyPair) {
  const words = Object.values(opening(role));
  const eseed = fixed(`${role} eseed`, 64);
  const nonce = fixed(`${role} nonce`, 12);
  const padding = fixed(`${role} padding`, PLAINTEXT - 1 - 32 * words.length);
  const plaintext = plaintextOf(roles[role], words, padding);
  const sealed = sealHybrid(to.ek, eseed, nonce, plaintext);
  open(sealed.ct, to.seed);
  assert.equal(hex(openEnvelope(to.secret, sealed.envelope)), hex(plaintext));
  return {
    role,
    opening: text(opening(role)),
    viewingSecret: hex(to.secret),
    ek: hex(to.ek),
    eseed: hex(eseed),
    nonce: hex(nonce),
    padding: hex(padding),
    plaintext: hex(plaintext),
    sharedSecret: hex(sealed.ss),
    key: hex(sealed.key),
    commitment: hex(sealed.commitment),
    envelope: hex(sealed.envelope),
    payloadHash: hash(sealed.envelope).toString(),
  };
}
const hybridVectors = [
  hybridVector("recipient", account),
  hybridVector("fee", feeViewing),
  hybridVector("direct", receive[0]),
];
function refundVector() {
  const words = Object.values(pending);
  const salt = fixed("refund salt", 32);
  salt[0] |= 0x80; // the salt is any 32 bytes
  const nonce = fixed("refund nonce", 12);
  const padding = fixed("refund padding", PLAINTEXT - 1 - 32 * words.length);
  const plaintext = plaintextOf(roles.refund, words, padding);
  const sealed = sealRefund(account.secret, salt, nonce, plaintext);
  assert.equal(hex(openEnvelope(account.secret, sealed.envelope)), hex(plaintext));
  return {
    role: "refund",
    opening: text(pending),
    viewingSecret: hex(account.secret),
    refundKey: hex(sealed.base),
    salt: hex(salt),
    nonce: hex(nonce),
    padding: hex(padding),
    plaintext: hex(plaintext),
    key: hex(sealed.key),
    tag: hex(sealed.tag),
    envelope: hex(sealed.envelope),
    payloadHash: hash(sealed.envelope).toString(),
  };
}
const refund = refundVector();

function envelopeRejections() {
  const good = Buffer.from(hybridVectors[0].envelope, "hex");
  const goodRefund = Buffer.from(refund.envelope, "hex");
  const flipped = (source: Bytes, at: number) => {
    const copy = Buffer.from(source);
    copy[at] ^= 1;
    return copy;
  };
  const withFormat = (source: Bytes, format: number) =>
    cat(Uint8Array.of(format), source.subarray(1));
  const eseed = fixed("rejection eseed", 64);
  const nonce = fixed("rejection nonce", 12);
  const pad = (count: number) => fixed("rejection padding", PLAINTEXT - 1 - 32 * count);
  const words = Object.values(pending);
  const hybrid = (plaintext: Bytes) =>
    sealHybrid(account.ek, eseed, nonce, plaintext).envelope;
  // Sealed so that only the all-zero X25519 check stands in the way of opening it.
  const lowOrder = () => {
    const { ct, ss } = lowOrderCiphertext(account, eseed);
    const { key, commitment } = hybridKeys(ss, ct, account.ek);
    const header = cat(Uint8Array.of(HYBRID), ct, nonce, commitment);
    return cat(header, aeadSeal(key, nonce, plaintextOf(0, words, pad(7)), header));
  };
  const cases: [name: string, reason: string, envelope: Bytes][] = [
    ["previous format byte 0x01, 384 bytes", "format", withFormat(goodRefund, 0x01)],
    ["format byte 0x01 on a 1,502-byte envelope", "format", withFormat(good, 0x01)],
    ["unknown format byte 0x04", "format", withFormat(good, 0x04)],
    ["hybrid format byte on a 384-byte envelope", "format", withFormat(goodRefund, HYBRID)],
    ["refund format byte on a 1,502-byte envelope", "format", withFormat(good, REFUND)],
    ["one byte short", "format", good.subarray(0, -1)],
    ["KEM ciphertext only", "format", good.subarray(0, 1 + CT)],
    ["one byte long", "format", cat(good, Uint8Array.of(0))],
    ["empty", "format", new Uint8Array(0)],
    ["implicit rejection: ML-KEM ciphertext changed", "non-match", flipped(good, 1)],
    ["X25519 ciphertext changed", "non-match", flipped(good, 1 + 1088)],
    ["nonce changed", "aead", flipped(good, 1 + CT)],
    ["key commitment changed", "non-match", flipped(good, HYBRID_HEADER - 1)],
    ["ciphertext changed", "aead", flipped(good, HYBRID_HEADER)],
    ["authentication tag changed", "aead", flipped(good, good.length - 1)],
    ["wrong key: sealed to another address", "non-match", Buffer.from(hybridVectors[2].envelope, "hex")],
    ["low-order X25519 ciphertext, all zero", "non-match", lowOrder()],
    ["refund role in a hybrid envelope", "role", hybrid(plaintextOf(1, words, pad(7)))],
    ["unknown role 4", "role", hybrid(plaintextOf(4, words, pad(7)))],
    ["field word equal to r", "field", hybrid(plaintextOf(0, [r, ...words.slice(1)], pad(7)))],
    ["refund salt changed", "non-match", flipped(goodRefund, 1)],
    ["refund ciphertext changed", "aead", flipped(goodRefund, REFUND_HEADER)],
    [
      "recipient role in a refund envelope",
      "role",
      sealRefund(account.secret, fixed("rejection salt", 32), nonce, plaintextOf(0, words, pad(7)))
        .envelope,
    ],
  ];
  return cases.map(([name, reason, envelope]) => {
    assert.throws(() => openEnvelope(account.secret, envelope), { message: reason }, name);
    return { name, reason, viewingSecret: hex(account.secret), envelope: hex(envelope) };
  });
}

// ---- RFQ messages -------------------------------------------------------------------------------

const RFQ_VERSION = 2;
const RFQ_BUCKETS = { request: 4096, quote: 1024, acceptance: 24576, "maker-leg": 12288 };
type RfqKind = keyof typeof RFQ_BUCKETS;
const mailbox = (ek: Bytes) =>
  hex(sha256(utf8("seal.rfq.mailbox"), Uint8Array.of(SUITE), ek));
const rfqKey = (ss: Bytes, ct: Bytes, ek: Bytes) =>
  hkdf(ss, cat(ct, ek), "seal.xwing.rfq-key", 32);
const rfqAad = (kind: string, id: string) =>
  utf8(`seal.rfq:${kind}:${chainId}:${pool}:${adapter}:${id}`);
function padMessage(kind: RfqKind, json: Bytes): Bytes {
  const size = RFQ_BUCKETS[kind];
  assert.ok(4 + json.length <= size, "RFQ message too large");
  const padded = Buffer.alloc(size);
  padded.writeUInt32BE(json.length);
  padded.set(json, 4);
  return padded;
}
interface RfqEnvelope {
  version: number;
  suite: number;
  kemCiphertext: string;
  nonce: string;
  ciphertext: string;
}
const lowerHex = (value: unknown, length: number) => {
  if (typeof value !== "string" || value.length !== 2 * length || !/^[0-9a-f]*$/.test(value))
    throw new Error("format");
  return Buffer.from(value, "hex");
};
function openRfq(kind: RfqKind, id: string, to: KeyPair, envelope: RfqEnvelope) {
  if (
    Object.keys(envelope).sort().join() !== "ciphertext,kemCiphertext,nonce,suite,version" ||
    envelope.suite !== SUITE ||
    envelope.version !== RFQ_VERSION
  )
    throw new Error("format");
  const ct = lowerHex(envelope.kemCiphertext, CT);
  const nonce = lowerHex(envelope.nonce, 12);
  const bucket = RFQ_BUCKETS[kind];
  const ciphertext = lowerHex(envelope.ciphertext, bucket + 16);
  let padded: Buffer;
  try {
    const key = rfqKey(decapsulate(ct, to.seed), ct, to.ek);
    padded = Buffer.from(aeadOpen(key, nonce, ciphertext, rfqAad(kind, id)));
  } catch {
    throw new Error("aead");
  }
  const length = padded.readUInt32BE();
  if (length > bucket - 4 || padded.subarray(4 + length).some((byte) => byte !== 0))
    throw new Error("padding");
  return padded.subarray(4, 4 + length).toString("utf8");
}
function sealRfq(kind: string, id: string, ek: Bytes, eseed: Bytes, nonce: Bytes, padded: Bytes) {
  const { ct, ss } = seal(ek, eseed);
  const key = rfqKey(ss, ct, ek);
  const envelope: RfqEnvelope = {
    version: RFQ_VERSION,
    suite: SUITE,
    kemCiphertext: hex(ct),
    nonce: hex(nonce),
    ciphertext: hex(aeadSeal(key, nonce, padded, rfqAad(kind, id))),
  };
  return { ss, key, envelope };
}
const big = (value: bigint | string) => ({ $rfqBigInt: value.toString() });
const leg = (label: string) => ({
  data: {
    executor: adapter,
    deadline: big("1900000000"),
    recipientPayloadHash: big("0"),
    recoveryHash: `0x01${hex(fixed(`${label} hint`, 31))}`,
  },
  proof: {
    data: `0x${hex(fixed(`${label} proof`, 768))}`,
    profile: big("1"),
    signals: Array.from({ length: 71 }, (_, i) => big(field(`${label} signal ${i}`))),
  },
});
const address20 = (label: string) => `0x${hex(fixed(label, 20))}`;
const rfqMessages = {
  request: {
    version: RFQ_VERSION,
    id: rfqId,
    sellPosition: address20("sell position"),
    buyPosition: address20("buy position"),
    sellShares: big(10n ** 24n),
    takerPrecommitment: big(field("taker precommitment")),
    receiveSalt: big(field("taker salt")),
    replyKey: hex(reply.ek),
    expiresAt: 1900000000,
  },
  quote: {
    version: RFQ_VERSION,
    requestId: rfqId,
    maker: address20("maker"),
    buyShares: big(2n * 10n ** 24n),
    makerPrecommitment: big(field("maker precommitment")),
    receiveSalt: big(field("maker salt")),
    deadline: 1900000000,
    validUntil: 1899999990,
    signature: `0x${hex(fixed("quote signature", 65))}`,
  },
  acceptance: {
    version: RFQ_VERSION,
    requestId: rfqId,
    quoteDigest: `0x${hex(fixed("quote digest", 32))}`,
    leg: leg("taker"),
  },
  "maker-leg": leg("maker"),
};
const rfqVectors = Object.entries(rfqMessages).map(([name, message]) => {
  const kind = name as RfqKind;
  const to = kind === "request" || kind === "acceptance" ? maker : reply;
  const json = JSON.stringify(message);
  const padded = padMessage(kind, utf8(json));
  const eseed = fixed(`rfq ${kind} eseed`, 64);
  const nonce = fixed(`rfq ${kind} nonce`, 12);
  const sealed = sealRfq(kind, rfqId, to.ek, eseed, nonce, padded);
  open(Buffer.from(sealed.envelope.kemCiphertext, "hex"), to.seed);
  assert.equal(openRfq(kind, rfqId, to, sealed.envelope), json);
  return {
    kind,
    chainId,
    pool,
    adapter,
    id: rfqId,
    to: mailbox(to.ek),
    recipientSecret: hex(to.secret),
    eseed: hex(eseed),
    json,
    bucket: padded.length,
    aad: rfqAad(kind, rfqId).toString(),
    sharedSecret: hex(sealed.ss),
    key: hex(sealed.key),
    envelope: sealed.envelope,
  };
});
const lowOrderNonce = fixed("low order nonce", 12);
function rfqRejections() {
  const degenerate = lowOrderCiphertext(reply, fixed("rfq low order", 64));
  const quoteVector = rfqVectors.find((v) => v.kind === "quote")!;
  const lowOrder: RfqEnvelope = {
    version: RFQ_VERSION,
    suite: SUITE,
    kemCiphertext: hex(degenerate.ct),
    nonce: hex(lowOrderNonce),
    ciphertext: hex(
      aeadSeal(
        rfqKey(degenerate.ss, degenerate.ct, reply.ek),
        lowOrderNonce,
        padMessage("quote", utf8(quoteVector.json)),
        rfqAad("quote", rfqId),
      ),
    ),
  };
  const good = rfqVectors.find((v) => v.kind === "quote")!;
  const base = good.envelope;
  const flip = (text: string) => (text[0] === "0" ? "1" : "0") + text.slice(1);
  const raw = (padded: Bytes) =>
    sealRfq("quote", rfqId, reply.ek, fixed("rfq rejection", 64), fixed("rfq rejection nonce", 12), padded)
      .envelope;
  const dirty = Buffer.from(padMessage("quote", utf8(good.json)));
  dirty[dirty.length - 1] = 1;
  const overlong = Buffer.alloc(1024);
  overlong.writeUInt32BE(1021);
  const { version, kemCiphertext, nonce, ciphertext } = base;
  const cases: [name: string, reason: string, envelope: unknown, kind?: RfqKind, id?: string][] = [
    ["previous envelope version 1", "format", { ...base, version: 1 }],
    [
      "previous ephemeralKey field",
      "format",
      { version: 1, ephemeralKey: "11".repeat(32), nonce, ciphertext },
    ],
    ["unknown version 3", "format", { ...base, version: 3 }],
    ["reserved suite 3", "format", { ...base, suite: 3 }],
    ["no suite", "format", { version, kemCiphertext, nonce, ciphertext }],
    ["extra field", "format", { ...base, ephemeralKey: "11".repeat(32) }],
    ["uppercase hex", "format", { ...base, kemCiphertext: kemCiphertext.toUpperCase() }],
    ["0x prefix", "format", { ...base, nonce: `0x${nonce}` }],
    ["short KEM ciphertext", "format", { ...base, kemCiphertext: kemCiphertext.slice(2) }],
    ["truncated ciphertext", "format", { ...base, ciphertext: ciphertext.slice(0, -2) }],
    ["implicit rejection: KEM ciphertext changed", "aead", { ...base, kemCiphertext: flip(kemCiphertext) }],
    ["low-order X25519 ciphertext, otherwise valid", "aead", lowOrder],
    ["ciphertext changed", "aead", { ...base, ciphertext: flip(ciphertext) }],
    ["opened as another kind", "format", base, "request"],
    ["opened under another id", "aead", base, "quote", `0x${"22".repeat(32)}`],
    ["another kind's bucket", "format", raw(Buffer.alloc(4096))],
    ["not a bucket size", "format", raw(Buffer.alloc(2048))],
    ["nonzero padding", "padding", raw(dirty)],
    ["length past the bucket", "padding", raw(overlong)],
  ];
  assert.equal(version, RFQ_VERSION);
  return cases.map(([name, reason, envelope, kind = "quote", id = rfqId]) => {
    assert.throws(
      () => openRfq(kind, id, reply, envelope as RfqEnvelope),
      { message: reason },
      name,
    );
    return { name, reason, kind, id, recipientSecret: hex(reply.secret), envelope };
  });
}

// ---- Relay submissions --------------------------------------------------------------------------

const RELAY_VERSION = 3;
const RELAY_CLASSES = [24576, 32768, 57344];
const prefixed = (value: Bytes) => `0x${hex(value)}`;
const relayKey = (ss: Bytes, ct: Bytes, ek: Bytes) =>
  hkdf(ss, cat(ct, ek), "seal.xwing.relay-key", 32);
const relayIdHash = (id: string) => hex(sha256(utf8(`seal.relay-intent-id:${id}`)));
const relayAad = (kind: string, id: string) =>
  utf8(`seal.relay-${kind}:${relayIdHash(id)}:${chainId}:${pool}`);
function sealRelay(ek: Bytes, eseed: Bytes, nonce: Bytes, plaintext: Bytes, aad: Bytes) {
  const { ct, ss } = seal(ek, eseed);
  const key = relayKey(ss, ct, ek);
  return {
    ss,
    key,
    envelope: {
      version: RELAY_VERSION,
      suite: SUITE,
      kemCiphertext: prefixed(ct),
      nonce: prefixed(nonce),
      ciphertext: prefixed(aeadSeal(key, nonce, plaintext, aad)),
    },
  };
}
type RelayEnvelope = ReturnType<typeof sealRelay>["envelope"];
const prefixedHex = (value: unknown, length: number) => {
  if (typeof value !== "string" || !value.startsWith("0x")) throw new Error("format");
  return lowerHex(value.slice(2), length);
};
function openRelay(to: KeyPair, envelope: RelayEnvelope, aad: Bytes, classes?: number[]) {
  if (
    Object.keys(envelope).sort().join() !== "ciphertext,kemCiphertext,nonce,suite,version" ||
    envelope.suite !== SUITE ||
    envelope.version !== RELAY_VERSION
  )
    throw new Error("format");
  const ct = prefixedHex(envelope.kemCiphertext, CT);
  const nonce = prefixedHex(envelope.nonce, 12);
  const length = (envelope.ciphertext.length - 2) / 2 - 16;
  if (classes && !classes.includes(length)) throw new Error("format");
  const sealed = prefixedHex(envelope.ciphertext, length + 16);
  try {
    const key = relayKey(decapsulate(ct, to.seed), ct, to.ek);
    return Buffer.from(aeadOpen(key, nonce, sealed, aad)).toString("utf8");
  } catch {
    throw new Error("aead");
  }
}
const relayId = hex(fixed("quote id", 32));
const relayJson = JSON.stringify({
  quote: { id: relayId, operation: "transfer" },
  request: {
    quoteId: relayId,
    feePayload: `0x${hybridVectors[1].envelope}`,
    recipientPayload: `0x${hybridVectors[0].envelope}`,
    refundPayload: `0x${refund.envelope}`,
  },
});
const relayPadded = utf8(relayJson.padEnd(RELAY_CLASSES[0], " "));
function relayVector() {
  const eseed = fixed("relay eseed", 64);
  const nonce = fixed("relay nonce", 12);
  const aad = relayAad("intent", relayId);
  const sealed = sealRelay(submission.ek, eseed, nonce, relayPadded, aad);
  open(Buffer.from(sealed.envelope.kemCiphertext.slice(2), "hex"), submission.seed);
  assert.equal(
    openRelay(submission, sealed.envelope, aad, RELAY_CLASSES).trimEnd(),
    relayJson,
  );
  return {
    id: relayId,
    chainId,
    pool,
    submissionSeed: hex(submission.secret),
    eseed: hex(eseed),
    json: relayJson,
    class: RELAY_CLASSES[0],
    aad: aad.toString(),
    sharedSecret: hex(sealed.ss),
    key: hex(sealed.key),
    envelope: sealed.envelope,
  };
}
const relay = relayVector();
function relayDeterministic() {
  const quoteKey = fixed("quote key", 32);
  const key = hkdf(quoteKey, "seal.xwing", "seal.xwing|submission-seal", 32);
  const aad = relayAad("intent", relayId);
  const plaintext = utf8(JSON.stringify({ retried: true }).padEnd(RELAY_CLASSES[0], " "));
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(aad.length));
  const derive = (label: string) => hmac(key, utf8(label), submission.ek, length, aad, plaintext);
  const eseed = cat(derive("seal.xwing.relay-eseed-m"), derive("seal.xwing.relay-eseed-x"));
  const nonce = derive("seal.xwing.relay-nonce").subarray(0, 12);
  const sealed = sealRelay(submission.ek, eseed, nonce, plaintext, aad);
  openRelay(submission, sealed.envelope, aad, RELAY_CLASSES);
  return {
    quoteKey: hex(quoteKey),
    queueSealKey: hex(key),
    ek: hex(submission.ek),
    aad: aad.toString(),
    json: JSON.stringify({ retried: true }),
    class: RELAY_CLASSES[0],
    eseed: hex(eseed),
    nonce: hex(nonce),
    envelopeSha256: hex(sha256(utf8(JSON.stringify(sealed.envelope)))),
  };
}
function relayAtRest() {
  const eseed = fixed("at rest eseed", 64);
  const nonce = fixed("at rest nonce", 12);
  const plaintext = `0x${hybridVectors[1].envelope}`;
  const aad = utf8("seal.relayer.earnings");
  const sealed = sealRelay(submission.ek, eseed, nonce, utf8(plaintext), aad);
  assert.equal(openRelay(submission, sealed.envelope, aad), plaintext);
  return { aad: aad.toString(), eseed: hex(eseed), plaintext, envelope: sealed.envelope };
}
function relayRejections() {
  const degenerate = lowOrderCiphertext(submission, fixed("relay low order", 64));
  const lowOrder = {
    version: RELAY_VERSION,
    suite: SUITE,
    kemCiphertext: prefixed(degenerate.ct),
    nonce: prefixed(lowOrderNonce),
    ciphertext: prefixed(
      aeadSeal(
        relayKey(degenerate.ss, degenerate.ct, submission.ek),
        lowOrderNonce,
        relayPadded,
        relayAad("intent", relayId),
      ),
    ),
  };
  const base = relay.envelope;
  const flip = (value: string) => value.slice(0, -1) + (value.endsWith("0") ? "1" : "0");
  const short = sealRelay(
    submission.ek,
    fixed("relay rejection", 64),
    fixed("relay rejection nonce", 12),
    utf8(relayJson),
    relayAad("intent", relayId),
  ).envelope;
  const { nonce, ciphertext } = base;
  const cases: [name: string, reason: string, envelope: unknown, aad?: Bytes][] = [
    ["previous version 1", "format", { ...base, version: 1 }],
    ["previous version 2", "format", { ...base, version: 2 }],
    ["unknown version 4", "format", { ...base, version: 4 }],
    ["reserved suite 3", "format", { ...base, suite: 3 }],
    [
      "previous ephemeralKey field",
      "format",
      { version: 1, ephemeralKey: `0x${"11".repeat(32)}`, nonce, ciphertext },
    ],
    ["unprefixed KEM ciphertext", "format", { ...base, kemCiphertext: base.kemCiphertext.slice(2) }],
    ["short KEM ciphertext", "format", { ...base, kemCiphertext: base.kemCiphertext.slice(0, -2) }],
    ["not a size class", "format", short],
    ["implicit rejection: ML-KEM ciphertext changed", "aead", { ...base, kemCiphertext: `0x${base.kemCiphertext[2] === "0" ? "1" : "0"}${base.kemCiphertext.slice(3)}` }],
    ["X25519 ciphertext changed", "aead", { ...base, kemCiphertext: flip(base.kemCiphertext) }],
    ["low-order X25519 ciphertext, otherwise valid", "aead", lowOrder],
    ["opened for another quote", "aead", base, relayAad("intent", hex(fixed("other id", 32)))],
    ["opened as a signed row", "aead", base, relayAad("signed", relayId)],
  ];
  return cases.map(([name, reason, envelope, aad = relayAad("intent", relayId)]) => {
    assert.throws(
      () => openRelay(submission, envelope as RelayEnvelope, aad, RELAY_CLASSES),
      { message: reason },
      name,
    );
    const { ciphertext: sealed, ...rest } = envelope as RelayEnvelope;
    // A long ciphertext repeated from the accepted vector is named, not copied.
    return {
      name,
      reason,
      aad: aad.toString(),
      submissionSeed: hex(submission.secret),
      envelope: sealed === ciphertext ? { ...rest, ciphertext: "<relay.accepted>" } : envelope,
    };
  });
}

// ---- Output -------------------------------------------------------------------------------------

const vectors = {
  notice: "Public synthetic test data. Never use these keys or random bytes with funds.",
  suite: {
    kem: "draft-connolly-cfrg-xwing-kem-11",
    kdf: "HKDF-SHA256",
    aead: "ChaCha20-Poly1305",
    seedBytes: 32,
    ekBytes: EK,
    ctBytes: CT,
    sharedSecretBytes: 32,
    id: SUITE,
    hybridEnvelopeBytes: 1502,
    refundEnvelopeBytes: 384,
    plaintextBytes: PLAINTEXT,
    rfqBuckets: RFQ_BUCKETS,
    relayClasses: RELAY_CLASSES,
    addressBytes: 1258,
  },
  xwing,
  keys: {
    phrase,
    rootSeed: hex(rootSeed),
    chainId,
    pool,
    account: describeKey(account),
    refundKey: hex(refundRoot(account.secret)),
    receive: receive.map((key) => ({ index: key.index, ...describeKey(key) })),
    link: { nonce: linkNonce, ...describeKey(link) },
    rfqReply: { requestId: rfqId, mailbox: mailbox(reply.ek), ...describeKey(reply) },
    maker: { mailbox: mailbox(maker.ek), ...describeKey(maker) },
    submission: {
      queueMacKey: hex(hkdf(submission.secret, "seal.xwing", "seal.xwing|submission-mac", 32)),
      ...describeKey(submission),
    },
    feeViewing: describeKey(feeViewing),
  },
  envelopes: { hybrid: hybridVectors, refund, rejected: envelopeRejections() },
  rfq: { messages: rfqVectors, rejected: rfqRejections() },
  relay: {
    accepted: relay,
    deterministic: relayDeterministic(),
    atRest: relayAtRest(),
    rejected: relayRejections(),
  },
};
const rendered = JSON.stringify(vectors, null, 2) + "\n";
if (process.argv.slice(2).length === 1 && process.argv[2] === "--write") {
  assert.ok(nodeHasMlKem, "Writing needs Node.js 24.7 or later, which checks the vectors");
  for (const target of targets) {
    await mkdir(new URL("./", target), { recursive: true });
    await writeFile(target, rendered);
  }
  console.log("Wrote the X-Wing vectors; draft vectors, round trips and rejections passed.");
} else {
  assert.equal(
    process.argv.length,
    2,
    "Usage: node --experimental-strip-types scripts/spec/xwing-vectors.ts [--write]",
  );
  for (const target of targets) {
    const published = await readFile(target, "utf8");
    assert.equal(
      published,
      rendered,
      `${target.pathname} differs; review source changes before regenerating.`,
    );
  }
  console.log(
    `X-Wing vectors match; draft vectors, round trips and rejections passed${nodeHasMlKem ? ", checked against node:crypto" : "; this Node.js has no ML-KEM to check against"}.`,
  );
}
