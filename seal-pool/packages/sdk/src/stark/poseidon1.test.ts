// The TypeScript Poseidon1-16 against seal-core: its permutation vectors (the Solidity hasher's
// fixture), the account keys of the SDK vectors, the payment-link keys and the pinned prover.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REPOSITORY, loadNodeProver } from "./testProver.js";
import { poseidon1Permute, spendingKeyPk } from "./poseidon1.js";
import { createRootPhrase } from "../mnemonic.js";

const read = (path: string) =>
  JSON.parse(readFileSync(`${REPOSITORY}${path}`, "utf8"));

describe("Poseidon1-16 over KoalaBear", () => {
  it("permutes as seal-core does", () => {
    const { perms } = read(
      "seal-pool/packages/contracts/test/fixtures/seal/poseidon1.json",
    );
    expect(perms.length).toBeGreaterThan(0);
    for (const { input, output } of perms)
      expect(poseidon1Permute(input)).toEqual(output);
  });

  it("derives the key of a spending key", async () => {
    const { accounts } = read("crates/seal-core/testdata/sdk-vectors.json");
    for (const { sk, pk } of accounts) expect(spendingKeyPk(sk)).toBe(pk);
    const { links } = read("crates/seal-core/testdata/keys.json");
    for (const { sk, pk } of links) expect(spendingKeyPk(sk)).toBe(pk);
    // The prover's own derivation of an account's key from fresh words.
    const helpers = await loadNodeProver();
    const words = createRootPhrase();
    const { sk } = helpers.depositNote(
      words,
      1n,
      "0x0000000000000000000000000000000000000001",
    );
    expect(spendingKeyPk(sk!)).toBe(helpers.accountPk(words));
  });

  it("refuses what isn't a key", () => {
    expect(() => spendingKeyPk([1, 2, 3])).toThrow();
    expect(() => spendingKeyPk([1, 2, 3, 4, 5, 6, 7, 2_130_706_433])).toThrow();
  });
});
