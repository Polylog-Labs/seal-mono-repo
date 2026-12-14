// Shared with docs/public/spec/seal-xwing-vectors.json. See docs/hash-based/SPEC.md §4.13.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { shake256 } from "@noble/hashes/sha3.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBLIC_KEY_BYTES,
  XWING_SUITE,
  XWingKey,
  XWingSeedKey,
  encapsulateXWing,
  expandXWingSecret,
  isXWingPublicKey,
  parseXWingPublicKey,
  xwingPublicKey,
  type XWingUse,
} from "../src/xwing.js";
import {
  coverMemo,
  openEnvelope,
  openNoteMemo,
  sealEnvelope,
  sealNoteMemo,
  viewingKeyPair,
} from "../src/stark/memo.js";
import { sealRelayFrame } from "../src/stark/relayEnvelope.js";

const v = JSON.parse(
  readFileSync(new URL("./fixtures/xwing-vectors.json", import.meta.url), "utf8"),
);
/** A random source that returns `values` in turn. */
const supply = (...values: string[]) => {
  const left = values.map(hexToBytes);
  return (length: number) => {
    const next = left.shift();
    if (next?.length !== length) throw new Error(`asked for ${length} bytes`);
    return next;
  };
};
/** The bytes every array held when it was zeroed while `run` ran, in hex. */
async function wiped(run: () => unknown): Promise<string[]> {
  const seen: string[] = [];
  const fill = Uint8Array.prototype.fill;
  const spy = vi
    .spyOn(Uint8Array.prototype, "fill")
    .mockImplementation(function (this: Uint8Array, value, start, end) {
      if (value === 0 && start === undefined) seen.push(bytesToHex(this));
      return fill.call(this, value, start, end) as never;
    });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return seen;
}

describe("X-Wing", () => {
  it("has the suite's sizes", () => {
    expect(XWING_SUITE).toBe(v.suite.id);
    expect(XWING_PUBLIC_KEY_BYTES).toBe(v.suite.ekBytes);
    expect(XWING_CIPHERTEXT_BYTES).toBe(v.suite.ctBytes);
  });
  it("encapsulates as draft-connolly-cfrg-xwing-kem-11's vectors", () => {
    for (const { pk, eseed, ct, ss } of v.xwing.vectors) {
      const sealed = encapsulateXWing(hexToBytes(pk), supply(eseed));
      expect(bytesToHex(sealed.ciphertext)).toBe(ct);
      expect(bytesToHex(sealed.shared)).toBe(ss);
    }
  });
  it("checks every public key where it is parsed", () => {
    for (const { pk } of v.xwing.vectors) {
      expect(isXWingPublicKey(hexToBytes(pk))).toBe(true);
      expect(parseXWingPublicKey(pk, "")).toEqual(hexToBytes(pk));
      expect(parseXWingPublicKey(`0x${pk}`, "0x")).toEqual(hexToBytes(pk));
      expect(() => parseXWingPublicKey(pk, "0x")).toThrow();
      expect(() => parseXWingPublicKey(`0x${pk}`, "")).toThrow();
      expect(() => parseXWingPublicKey(pk.toUpperCase(), "")).toThrow();
    }
    expect(v.xwing.rejectedKeys.length).toBeGreaterThan(20);
    for (const { name, ek } of v.xwing.rejectedKeys) {
      expect(isXWingPublicKey(hexToBytes(ek)), name).toBe(false);
      expect(() => parseXWingPublicKey(ek, ""), name).toThrow();
      expect(() => encapsulateXWing(hexToBytes(ek)), name).toThrow(/public key/);
    }
    for (const value of [undefined, null, "", v.xwing.vectors[0].pk, [1]])
      expect(isXWingPublicKey(value)).toBe(false);
  });
  it("derives a key pair per use from a 32-byte parent", () => {
    const { account, receive, link, rfqReply, maker, submission, feeViewing } = v.keys;
    for (const key of [account, ...receive, link, rfqReply, maker, submission, feeViewing]) {
      const secret = hexToBytes(key.secret);
      expect(bytesToHex(expandXWingSecret(secret, key.use as XWingUse))).toBe(key.seed);
      expect(bytesToHex(xwingPublicKey(secret, key.use))).toBe(key.ek);
      expect(bytesToHex(new XWingKey(secret, key.use).publicKey)).toBe(key.ek);
    }
    expect(bytesToHex(expandXWingSecret(hexToBytes(account.secret), "refund"))).toBe(
      v.keys.refundKey,
    );
    expect(() => xwingPublicKey(new Uint8Array(31), "viewing")).toThrow("32 bytes");
    expect(() => xwingPublicKey(new Uint8Array(1216), "viewing")).toThrow("32 bytes");
  });
  it.each(["importKey", "deriveBits"] as const)("opens the published vector when WebCrypto %s is unavailable", async (operation) => {
    const { seed, ct, ss } = v.xwing.vectors[0];
    const unavailable = vi.spyOn(globalThis.crypto.subtle, operation).mockRejectedValue(new Error("Unavailable"));
    const key = new XWingSeedKey(hexToBytes(seed));
    try {
      expect(bytesToHex((await key.decapsulate(hexToBytes(ct)))!)).toBe(ss);
      expect(unavailable).toHaveBeenCalled();
    } finally {
      key.close();
      unavailable.mockRestore();
    }
  });
  it("takes nothing from a WebCrypto that answers an all-zero result", async () => {
    vi.spyOn(globalThis.crypto.subtle, "deriveBits").mockResolvedValue(new ArrayBuffer(32));
    try {
      const { seed, ct, ss } = v.xwing.vectors[0];
      const key = new XWingSeedKey(hexToBytes(seed));
      expect(bytesToHex((await key.decapsulate(hexToBytes(ct)))!)).toBe(ss);
      const low = v.xwing.decapsulation.nonMatch[0];
      expect(
        await new XWingSeedKey(hexToBytes(low.seed)).decapsulate(hexToBytes(low.ct)),
      ).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });
  it("reads a ciphertext once and gives out copies of its public key", async () => {
    const { seed, pk, ct, ss } = v.xwing.vectors[0];
    const key = new XWingSeedKey(hexToBytes(seed));
    const bytes = hexToBytes(ct);
    const running = key.decapsulate(bytes);
    bytes.fill(0);
    key.publicKey.fill(0);
    expect(bytesToHex((await running)!)).toBe(ss);
    expect(bytesToHex(key.publicKey)).toBe(pk);
    const viewing = new XWingKey(hexToBytes(v.keys.account.secret), "viewing");
    viewing.publicKey.fill(0);
    expect(bytesToHex(viewing.publicKey)).toBe(v.keys.account.ek);
  });
  it("wipes seeds, expanded keys and the randomness it was handed", async () => {
    const secret = hexToBytes(v.keys.rfqReply.secret);
    const seed = v.keys.rfqReply.seed;
    const expanded = shake256(hexToBytes(seed), { dkLen: 96 });
    const kemSecret = bytesToHex(ml_kem768.keygen(expanded.slice(0, 64)).secretKey);
    const ecSecret = bytesToHex(expanded.slice(64));
    let key!: XWingKey;
    expect(await wiped(() => (key = new XWingKey(secret, "rfq")))).toContain(seed);
    const closing = await wiped(() => key.close());
    expect(closing).toContain(kemSecret);
    expect(closing).toContain(ecSecret);
    // Ours and noble's copy.
    const derived = await wiped(() => xwingPublicKey(secret, "rfq"));
    expect(derived.filter((bytes) => bytes === seed)).toHaveLength(2);
    const random = new Uint8Array(64).fill(7);
    encapsulateXWing(xwingPublicKey(secret, "rfq"), () => random);
    expect(random).toEqual(new Uint8Array(64));

  });

  it("clears memo keys after encryption, decryption and rejected attachments", async () => {
    const vector = v.envelopes.hybrid[0];
    const viewing = viewingKeyPair(hexToBytes(vector.viewingSecret));
    const seed = hexToBytes(vector.eseed);
    const plain = hexToBytes(vector.plaintext);
    const nonce = hexToBytes(vector.nonce);
    const expected = [vector.sharedSecret, vector.key];
    const written = await wiped(() => {
      const bytes = sealEnvelope(viewing.publicKey, plain, seed, nonce);
      expect(bytesToHex(bytes)).toBe(vector.envelope);
    });
    expect(written).toEqual(expect.arrayContaining(expected));
    expect(bytesToHex(plain)).toBe(vector.plaintext);
    expect(bytesToHex(seed)).toBe(vector.eseed);
    const bytes = hexToBytes(vector.envelope);
    const read = (input: Uint8Array) =>
      openEnvelope(viewing.publicKey, viewing.secretKey, input);
    expect(await wiped(() => expect(read(bytes)).toEqual(plain))).toEqual(
      expect.arrayContaining(expected),
    );
    // One altered commitment and one altered authentication tag.
    for (const offset of [1 + XWING_CIPHERTEXT_BYTES + 12, bytes.length - 1]) {
      const changed = bytes.slice();
      changed[offset] ^= 1;
      expect(await wiped(() => expect(read(changed)).toBeUndefined())).toEqual(
        expect.arrayContaining(expected),
      );
    }
    // The higher-level reader owns the plaintext, even for another pool.
    expect(
      await wiped(() => openNoteMemo(viewing, 1n, "0x01", bytes)),
    ).toContain(vector.plaintext);
    expect(read(bytes)).toEqual(plain);
  });

  it("disposes of wallet randomness after a failed nonce draw", () => {
    const pub = hexToBytes(v.envelopes.hybrid[0].ek);
    for (const action of [
      coverMemo,
      (key: Uint8Array, random: (n: number) => Uint8Array) =>
        sealNoteMemo(
          key,
          1n,
          "0x01",
          { position: "1", shares: 1n, precommitment: "2" },
          random,
        ),
    ]) {
      const seed = new Uint8Array(64).fill(7);
      expect(() =>
        action(pub, (n) => {
          if (n === 12) throw new Error("nonce unavailable");
          return n === seed.length ? seed : new Uint8Array(n);
        }),
      ).toThrow("nonce unavailable");
      expect(seed).toEqual(new Uint8Array(64));
    }
  });

  it("clears the relay shared secret even when drawing the nonce fails", async () => {
    const vector = v.envelopes.hybrid[0];
    const quote = {
      id: "quote",
      chainId: "1",
      pool: "0x01",
      submissionKey: "0x" + vector.ek,
    };
    const frame = new Uint8Array(8).fill(1);
    const failed = await wiped(() => {
      expect(() =>
        sealRelayFrame(quote, frame, (n) =>
          n === 64 ? hexToBytes(vector.eseed) : new Uint8Array(0),
        ),
      ).toThrow("Invalid encryption randomness");
    });
    expect(failed).toContain(vector.sharedSecret);
    expect(frame).toEqual(new Uint8Array(8).fill(1));
  });

  it("opens nothing once closed, even what was already under way", async () => {
    const key = new XWingKey(hexToBytes(v.keys.rfqReply.secret), "rfq");
    const { ciphertext } = encapsulateXWing(key.publicKey);
    await expect(key.decapsulate(ciphertext.subarray(1))).rejects.toThrow("1,120");
    const running = key.decapsulate(ciphertext);
    key.close();
    await expect(running).rejects.toThrow("closed");
    await expect(key.decapsulate(ciphertext)).rejects.toThrow("closed");
  });
  it("refuses a random source of the wrong length", () => {
    const key = xwingPublicKey(new Uint8Array(32), "rfq");
    expect(() => encapsulateXWing(key, () => new Uint8Array(32))).toThrow("random");
  });
});
