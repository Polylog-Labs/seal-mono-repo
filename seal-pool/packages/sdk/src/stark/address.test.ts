// SEAL addresses (docs/hash-based/SPEC.md §4.13) against the published vectors,
// docs/public/spec/seal-address-vectors.json, which seal-cli's tests read too
// (seal-cli/src/address.rs). `SEAL_WRITE_ADDRESS_VECTORS=1` rewrites the file from this code.
import { readFileSync, writeFileSync } from "node:fs";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { describe, expect, it } from "vitest";
import {
  PACKED_VIEWING_KEY_BYTES,
  SEAL_ADDRESS_ALPHABET,
  SEAL_ADDRESS_BYTES,
  SEAL_ADDRESS_LENGTH,
  SEAL_ADDRESS_PREFIX,
  XWING_PUBLIC_KEY_BYTES,
  SealAddressError,
  decodeAddressBytes,
  encodeAddressBytes,
  isSealAddressText,
  packAddressViewingKey,
  sealCheckLetter,
  unpackAddressViewingKey,
  type SealAddressProblem,
} from "../paymentAddressFormat.js";
import {
  SEAL_ADDRESS_SUITE,
  decodeSealAddress,
  encodeSealAddress,
} from "./address.js";
import { ROLE_DIRECT, notePlaintext, readNote, scopeOf, wordKeys } from "./memo.js";
import { REPOSITORY, loadNodeProver } from "./testProver.js";

const FILE = `${REPOSITORY}docs/public/spec/seal-address-vectors.json`;
const h = await loadNodeProver();
const hex = (bytes: Uint8Array) => bytesToHex(bytes);
const PHRASES = [
  `${"abandon ".repeat(23)}art`,
  "absurd document sheriff demise dress october topic angry exact priority boat stay bleak divert boss raw option best history hunt unable toy exhaust face",
];

function account(words: string) {
  const keys = wordKeys(words);
  const pk = h.accountPk(keys.words);
  const viewingKey = keys.viewing.publicKey;
  const address = encodeSealAddress({ pk, viewingKey });
  return {
    words,
    pk,
    viewingKey: hex(viewingKey),
    packedViewingKey: hex(packAddressViewingKey(viewingKey)),
    bytes: hex(decodeAddressBytes(address)),
    address,
  };
}

/** The text of `bytes` with its checksum recomputed: a well-formed address of other bytes. */
function withChecksum(bytes: Uint8Array) {
  const out = Uint8Array.from(bytes);
  const sum = keccak_256(
    new Uint8Array([
      ...new TextEncoder().encode("SEAL address"),
      ...out.subarray(0, SEAL_ADDRESS_BYTES - 4),
    ]),
  );
  out.set(sum.subarray(0, 4), SEAL_ADDRESS_BYTES - 4);
  return encodeAddressBytes(out);
}
/** `letters` with its Luhn letter recomputed: passes the text checks. */
const relettered = (text: string) => {
  const letters = text.slice(SEAL_ADDRESS_PREFIX.length, -1);
  return SEAL_ADDRESS_PREFIX + letters + sealCheckLetter(letters);
};

function rejections(address: string): [string, SealAddressProblem, string][] {
  const bytes = decodeAddressBytes(address);
  const edit = (at: number, value: number) => {
    const out = Uint8Array.from(bytes);
    out[at] = value;
    return out;
  };
  const swap = (text: string, at: number) =>
    text.slice(0, at) + text[at + 1] + text[at] + text.slice(at + 2);
  const at = SEAL_ADDRESS_PREFIX.length + 100;
  // A letter changed to the next letter of the alphabet: the Luhn letter catches it.
  const next = (letter: string) =>
    SEAL_ADDRESS_ALPHABET[(SEAL_ADDRESS_ALPHABET.indexOf(letter) + 1) % 52];
  let swapAt = at;
  const pair = () => address[swapAt] + address[swapAt + 1];
  while (address[swapAt] === address[swapAt + 1] || ["Az", "zA"].includes(pair()))
    swapAt++;
  const changedChecksum = Uint8Array.from(bytes);
  changedChecksum[SEAL_ADDRESS_BYTES - 1] ^= 1;
  const pkLimb = Uint8Array.from(bytes);
  pkLimb.set([0x7f, 0, 0, 1], 1);
  const badPoly = Uint8Array.from(bytes);
  badPoly.fill(0xff, 33, 33 + 375);
  const topBit = Uint8Array.from(bytes);
  topBit[SEAL_ADDRESS_BYTES - 4 - 1] |= 0x80;
  const lowOrder = Uint8Array.from(bytes);
  lowOrder.fill(0, SEAL_ADDRESS_BYTES - 4 - 32, SEAL_ADDRESS_BYTES - 4);
  const tail = address.slice(SEAL_ADDRESS_PREFIX.length);
  return [
    ["no prefix", "prefix", tail],
    ["lowercase prefix", "prefix", `seal_${tail}`],
    [
      "hexadecimal address of an earlier version",
      "prefix",
      `0x${"ab".repeat(1248)}`,
    ],
    [
      "direct payment request of an earlier version",
      "prefix",
      `direct_0x${"ab".repeat(1248)}`,
    ],
    ["truncated", "length", address.slice(0, -1)],
    ["trailing space", "length", `${address} `],
    ["one letter longer", "length", `${address}A`],
    ["a digit for a letter", "alphabet", `${address.slice(0, at)}7${address.slice(at + 1)}`],
    ["an underscore for a letter", "alphabet", `${address.slice(0, -1)}_`],
    [
      "one letter changed",
      "check",
      `${address.slice(0, at)}${next(address[at])}${address.slice(at + 1)}`,
    ],
    ["check letter changed", "check", `${address.slice(0, -1)}${next(address.at(-1)!)}`],
    ["two adjacent letters swapped", "check", swap(address, swapAt)],
    [
      "first block above 2^56",
      "block",
      relettered(`${SEAL_ADDRESS_PREFIX}${"z".repeat(10)}${address.slice(15)}`),
    ],
    [
      "last block above 2^8",
      "block",
      relettered(`${address.slice(0, -3)}zzA`),
    ],
    ["suite 0x03", "suite", withChecksum(edit(0, 3))],
    ["checksum changed", "checksum", encodeAddressBytes(changedChecksum)],
    ["pk limb equal to p", "field", withChecksum(pkLimb)],
    ["packed ML-KEM polynomial out of range", "key", withChecksum(badPoly)],
    ["X25519 key with its top bit set", "key", withChecksum(topBit)],
    ["low-order X25519 key", "key", withChecksum(lowOrder)],
  ];
}

const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const USDC = `0x${"00".repeat(12)}1c7d4b196cb0c7b01d743fbc6116a902379c7238`;
const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;

/**
 * A direct payment to each vector account (role 6): the blind its sender drew, the precommitment
 * and commitment it makes with the receiver's `pk`, and the 321-byte plaintext with 0x07 padding.
 * Two payments of the same amount to one account with other blinds get other commitments.
 */
function directPayments(accounts: ReturnType<typeof account>[]) {
  const blinds = [
    [1, 2, 3, 4, 5, 6, 7],
    [0x7f000000, 0, 0x12345678, 0x7effffff, 9, 10, 11],
    [8, 9, 10, 11, 12, 13, 14],
  ];
  return blinds.map((blind, i) => {
    const recipientPk = accounts[i === 0 ? 0 : 1].pk;
    const precommitment = h.precommitment(recipientPk, blind);
    const shares = "12345";
    const scope = scopeOf(CHAIN, POOL);
    const plaintext = notePlaintext(
      {
        scope,
        position: BigInt(USDC),
        value: BigInt(shares),
        precommitment: BigInt(precommitment),
        salt: 0n,
        blind,
      },
      new Uint8Array(164).fill(7),
    );
    return {
      chainId: Number(CHAIN),
      pool: POOL,
      scope: word(scope),
      recipientPk,
      blind,
      precommitment,
      position: USDC,
      shares,
      cm: h.noteCommitment(USDC, shares, precommitment),
      plaintext: hex(plaintext),
    };
  });
}

/** Role-6 plaintexts a receiver refuses: a blind limb at or above p. */
function rejectedDirect() {
  const plaintext = notePlaintext(
    { scope: 1n, position: 2n, value: 3n, precommitment: 4n, salt: 0n, blind: [1, 2, 3, 4, 5, 6, 7] },
    new Uint8Array(164).fill(7),
  );
  const first = Uint8Array.from(plaintext);
  first.set([0x7f, 0, 0, 1], 129);
  const last = Uint8Array.from(plaintext);
  last.set([0xff, 0xff, 0xff, 0xff], 129 + 24);
  return [
    { name: "first blind limb equal to p", plaintext: hex(first) },
    { name: "last blind limb 2^32 - 1", plaintext: hex(last) },
  ];
}

function vectors() {
  const accounts = PHRASES.map(account);
  // The largest canonical limbs are well-formed.
  const edge = {
    pk: `0x${"7f000000".repeat(8)}`,
    viewingKey: accounts[1].viewingKey,
  };
  const edgeAddress = encodeSealAddress({
    ...edge,
    viewingKey: hexToBytes(edge.viewingKey),
  });
  const luhn = ["A", "B", "z", "AB", "BA", "Az", "zA", "SEALaddress", "zzzzzzzzzz"].map(
    (letters) => ({ letters, check: sealCheckLetter(letters) }),
  );
  return {
    about:
      "SEAL address vectors (docs/hash-based/SPEC.md §4.13). Written by seal-pool/packages/sdk/src/stark/address.test.ts (SEAL_WRITE_ADDRESS_VECTORS=1); checked by it and by seal-cli's address tests. Digests are bytes32 hex, field elements canonical u32.",
    notice:
      "Public synthetic test data. Never use these keys with funds.",
    format: {
      prefix: SEAL_ADDRESS_PREFIX,
      alphabet: SEAL_ADDRESS_ALPHABET,
      bytes: SEAL_ADDRESS_BYTES,
      length: SEAL_ADDRESS_LENGTH,
      blocks: { bytes: 7, letters: 10, count: 175, lastBytes: 1, lastLetters: 2 },
      check: "Luhn mod 52 over the 1,752 letters after the prefix",
      layout: [
        { field: "suite", bytes: 1, value: SEAL_ADDRESS_SUITE },
        { field: "pk", bytes: 32 },
        { field: "packedViewingKey", bytes: 1189 },
        { field: "checksum", bytes: 4, value: 'keccak256("SEAL address" ‖ bytes[0..1222])[0..4]' },
      ],
    },
    accounts,
    accepted: [{ ...edge, address: edgeAddress }],
    luhn,
    directPayments: directPayments(accounts),
    rejectedDirectPlaintexts: rejectedDirect(),
    rejected: rejections(accounts[0].address).map(([name, problem, address]) => ({
      name,
      problem,
      address,
    })),
  };
}

const rendered = JSON.stringify(vectors(), null, 2) + "\n";
if (process.env.SEAL_WRITE_ADDRESS_VECTORS === "1") writeFileSync(FILE, rendered);
const V = JSON.parse(readFileSync(FILE, "utf8"));

describe("SEAL addresses", () => {
  it("match the published vectors", () => {
    expect(rendered).toBe(readFileSync(FILE, "utf8"));
  });
  it.each([-1, 1])("refuses address and key buffers that are off by %i byte", (delta) => {
    expect(() => encodeAddressBytes(new Uint8Array(SEAL_ADDRESS_BYTES + delta))).toThrow("1,226 bytes");
    expect(() => packAddressViewingKey(new Uint8Array(XWING_PUBLIC_KEY_BYTES + delta))).toThrow("viewing key length");
    expect(() => unpackAddressViewingKey(new Uint8Array(PACKED_VIEWING_KEY_BYTES + delta))).toThrow("viewing key length");
  });
  it("checks the viewing key before encoding an address", () => {
    const { pk } = V.accounts[0];
    const viewingKey = new Uint8Array(XWING_PUBLIC_KEY_BYTES);
    expect(() => encodeSealAddress({ pk, viewingKey })).toThrow(SealAddressError);
  });
  it("decode to their keys", () => {
    for (const a of V.accounts) {
      expect(a.address).toHaveLength(SEAL_ADDRESS_LENGTH);
      expect(a.address).toMatch(/^SEAL_[A-Za-z]+$/);
      expect(isSealAddressText(a.address)).toBe(true);
      const decoded = decodeSealAddress(a.address);
      expect(decoded.pk).toBe(a.pk);
      expect(hex(decoded.viewingKey)).toBe(a.viewingKey);
      expect(h.accountPk(wordKeys(a.words).words)).toBe(a.pk);
    }
    for (const a of V.accepted) {
      const decoded = decodeSealAddress(a.address);
      expect(decoded.pk).toBe(a.pk);
      expect(hex(decoded.viewingKey)).toBe(a.viewingKey);
    }
  });
  it("direct payments: the receiver rebuilds the note from its key and the memo's blind", () => {
    for (const d of V.directPayments) {
      expect(h.precommitment(d.recipientPk, d.blind)).toBe(d.precommitment);
      expect(h.noteCommitment(d.position, d.shares, d.precommitment)).toBe(d.cm);
      const plaintext = hexToBytes(d.plaintext);
      expect(plaintext[0]).toBe(ROLE_DIRECT);
      expect(readNote(plaintext)).toEqual({
        scope: BigInt(d.scope),
        position: BigInt(d.position),
        value: BigInt(d.shares),
        precommitment: BigInt(d.precommitment),
        salt: 0n,
        blind: d.blind,
      });
    }
    for (const r of V.rejectedDirectPlaintexts)
      expect(readNote(hexToBytes(r.plaintext)), r.name).toBeUndefined();
  });
  it("refuse each damaged address with the check that failed", () => {
    for (const r of V.rejected) {
      let problem: string | undefined;
      try {
        decodeSealAddress(r.address);
      } catch (error) {
        expect(error, r.name).toBeInstanceOf(SealAddressError);
        problem = (error as SealAddressError).problem;
      }
      expect(problem, r.name).toBe(r.problem);
      expect(isSealAddressText(r.address), r.name).toBe(
        ["block", "suite", "checksum", "field", "key"].includes(r.problem),
      );
    }
  });
  it("catch every single-letter change and adjacent swap but A↔z in the check letter", () => {
    const letters = "ABCzyxAzzAqQ";
    const check = sealCheckLetter(letters);
    const valid = (text: string) => isLuhnValid(text);
    expect(valid(letters + check)).toBe(true);
    for (let i = 0; i <= letters.length; i++)
      for (const other of SEAL_ADDRESS_ALPHABET) {
        const text = letters + check;
        if (other === text[i]) continue;
        expect(valid(text.slice(0, i) + other + text.slice(i + 1))).toBe(false);
      }
    for (let a = 0; a < 52; a++)
      for (let b = 0; b < 52; b++) {
        if (a === b) continue;
        const x = SEAL_ADDRESS_ALPHABET[a] + SEAL_ADDRESS_ALPHABET[b];
        const y = SEAL_ADDRESS_ALPHABET[b] + SEAL_ADDRESS_ALPHABET[a];
        const missed = sealCheckLetter(x) === sealCheckLetter(y);
        expect(missed).toBe(
          (a === 0 && b === 51) || (a === 51 && b === 0),
        );
      }
  });
  it("Luhn letters match the vectors", () => {
    for (const v of V.luhn) expect(sealCheckLetter(v.letters)).toBe(v.check);
  });
});

/** Whether `text`'s last letter is the Luhn letter of the rest. */
function isLuhnValid(text: string) {
  return sealCheckLetter(text.slice(0, -1)) === text.at(-1);
}
