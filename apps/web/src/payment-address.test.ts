import { describe, expect, it } from "vitest";
import * as utils from "ethers";
import { decodeSealAddress } from "@seal-pool/sdk/stark";
import vectors from "../../../docs/public/spec/seal-address-vectors.json";
import {
  LEGACY_ADDRESS_PROBLEM,
  paymentAddress,
  parsePaymentAddress,
} from "./files";
import {
  canonicalContactAddress,
  contactAddressProblem,
  contactId,
  recentRecipients,
  upsertContact,
  validateContacts,
} from "./contacts";
import { transferRecipientError } from "./transfer-validation";

const chainId = 11155111;
const [vector] = vectors.accounts;
const address = vector.address;
/** What `main` saved before SEAL addresses: `0x ‖ pk ‖ viewing key`, and a direct request. */
const legacy = `0x${"33".repeat(32)}${vector.viewingKey}`;
const legacyDirect = `direct_0x${"44".repeat(32)}${vector.viewingKey}`;

describe("the SEAL address", () => {
  it("carries the key and viewing key byte for byte", () => {
    const parsed = parsePaymentAddress(address);
    expect(utils.toBeHex(parsed.spendKeyHash, 32)).toBe(vector.pk);
    expect(utils.hexlify(parsed.viewingPublicKey).slice(2)).toBe(
      vector.viewingKey,
    );
    expect(paymentAddress(parsed)).toBe(address);
    expect(decodeSealAddress(paymentAddress(parsed)).pk).toBe(vector.pk);
  });

  it("says which check a damaged address failed", () => {
    for (const r of vectors.rejected) {
      // The app drops whitespace a paste carries (below) before the SDK reads the letters.
      if (r.problem === "prefix" || r.name === "trailing space") continue;
      expect(() => parsePaymentAddress(r.address), r.name).toThrow(
        /SEAL address/,
      );
    }
    expect(() => parsePaymentAddress(address.slice(0, -1))).toThrow(
      /incomplete/,
    );
    const typo = vectors.rejected.find((r) => r.problem === "check")!.address;
    expect(() => parsePaymentAddress(typo)).toThrow(/typo/);
    expect(transferRecipientError("recipient@example.org")).toContain(
      "starts with SEAL_",
    );
  });

  it("reads an address broken over lines or spaced out", () => {
    const wrapped = `${address.slice(0, 900)}\n ${address.slice(900)}\n`;
    expect(parsePaymentAddress(wrapped).spendKeyHash).toBe(BigInt(vector.pk));
  });
});

it("gives each reader its own copy of the key", () => {
  const { viewingPublicKey } = parsePaymentAddress(address);
  const key = viewingPublicKey.slice();
  viewingPublicKey.fill(0);
  expect(parsePaymentAddress(address).viewingPublicKey).toEqual(key);
});

it("keeps one canonical address in a contact", () => {
  const existing = upsertContact([], ` ${address} `, chainId, "Alice", 1);
  expect(existing[0].address).toBe(address);
  expect(canonicalContactAddress(` ${address} `, chainId)).toBe(address);
  expect(contactId(address, chainId)).toBe(utils.id(`${chainId}:${address}`));
  expect(validateContacts(JSON.parse(JSON.stringify(existing)))).toEqual(
    existing,
  );
  const updated = upsertContact(existing, address, chainId, "Alice updated", 2);
  expect(updated).toEqual([
    { ...existing[0], name: "Alice updated", updatedAt: 2 },
  ]);
});

describe("an address an earlier version saved", () => {
  // A contact and a history entry as main wrote them: its id is the hash of its exact text.
  const saved = [legacy, legacyDirect].map((text, i) => ({
    id: utils.id(`${chainId}:${text}`),
    chainId,
    address: text,
    name: `Old ${i}`,
    createdAt: 1,
    updatedAt: 1,
  }));

  it("loads unchanged, so the account opens", () => {
    expect(validateContacts(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(
      recentRecipients(
        [{ kind: "send", recipient: legacy, timestamp: 1 } as never],
        chainId,
      ),
    ).toEqual([legacy]);
  });

  it("is never paid and asks for the new SEAL address", () => {
    for (const text of [legacy, legacyDirect]) {
      expect(contactAddressProblem(text, chainId)).toBe(LEGACY_ADDRESS_PROBLEM);
      expect(() => parsePaymentAddress(text)).toThrow(LEGACY_ADDRESS_PROBLEM);
      expect(() => upsertContact([], text, chainId, "New")).toThrow();
    }
  });

  it("is replaced by saving the person's new address", () => {
    const replaced = upsertContact(saved, address, chainId, "Old 0", 2);
    expect(replaced.map((c) => c.address)).toContain(address);
    expect(replaced).toHaveLength(3);
  });
});
