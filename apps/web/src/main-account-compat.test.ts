/**
 * A device vault and an account file as main's build wrote them (21e146915, before #368's
 * compaction), and as that build read them back (test-support/main-account/write.ts). This build
 * reads both the same; its next save leaves out only what account-compaction.ts names.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { deriveRootKeys, vaultKeysFromPhrase } from "./account-root";
import { importVaultKey } from "./account-file";
import { encodeAccountDocument, STACK } from "./account-document";
import { decryptVault, encryptVault, poolEntryOf, vaultWords } from "./storage";
import { readAccountFile } from "./private-account";
import { RFQ_REQUEST_GRACE_SECONDS } from "./account-compaction";
import { h32 } from "../test-support/pool-state";

const phrase = `${"abandon ".repeat(23)}art`;
const fixture = (name: string) =>
  readFileSync(
    new URL(`../test-support/main-account/${name}`, import.meta.url),
    "utf8",
  );
const open = async () => {
  const key = await importVaultKey((await deriveRootKeys(phrase)).vaultKey);
  const { keys } = await vaultKeysFromPhrase(phrase);
  return {
    key,
    storageKey: `seal:account:v1:11155111:sepolia:${keys.accountId!.toLowerCase()}`,
  };
};

describe("what main's build saved", () => {
  it("reads the device vault as main read it", async () => {
    const { key, storageKey } = await open();
    const read = await decryptVault(fixture("vault.json"), key);
    expect(
      JSON.stringify({
        words: vaultWords(read),
        access: read.access,
        createdAt: read.createdAt,
        document: encodeAccountDocument({
          stack: STACK,
          exportedAt: 0,
          pools: [poolEntryOf(read, storageKey)!],
        }),
      }),
    ).toBe(fixture("vault-read.json"));
  });

  it("reads the account file as main read it", async () => {
    const { key } = await open();
    const { document } = await readAccountFile(
      fixture("account-file.json"),
      key,
    );
    expect(document.pools).toHaveLength(2);
    expect(JSON.stringify(encodeAccountDocument(document))).toBe(
      fixture("account-file-read.json"),
    );
  });

  it("saves it again without what is final and needed for nothing, and nothing else", async () => {
    const { key } = await open();
    const read = await decryptVault(fixture("vault.json"), key);
    const again = await decryptVault(await encryptVault(read, key), key);
    const before = read.sealWallet!;
    const after = again.sealWallet!;
    expect(after.notes).toEqual(before.notes);
    expect(
      after.notes.find((n) => n.source === "link" && n.pending)?.sk,
    ).toHaveLength(8);
    expect(after.legs).toEqual(before.legs);
    expect(after.announced).toEqual(before.announced);
    // A landed payment's memo goes; a reclaimable payment keeps its opening.
    expect(after.sent).toEqual(
      before.sent.map(({ memo, ...payment }) =>
        payment.tx ? payment : { ...payment, ...(memo ? { memo } : {}) },
      ),
    );
    const seconds = Date.now() / 1000;
    expect(after.requests).toEqual(
      before.requests.filter(
        (r) =>
          r.purpose !== "rfq" ||
          r.until! + RFQ_REQUEST_GRACE_SECONDS >= Math.floor(seconds),
      ),
    );
    expect(after.requests.map((r) => r.purpose)).toContain("direct");
    // Kept: the open payment, the reclaim of a sent payment and the unsent withdrawal. The
    // order's cancellation is kept in the order.
    expect(after.inFlight.map((r) => r.id)).toEqual([
      h32(0x60),
      h32(0x90),
      h32(0xc0),
    ]);
    expect(after.intents.map((i) => i.id)).toEqual(
      before.intents.map((i) => i.id),
    );
    expect(after.intents[0].cancelled).toBe(h32(0xa7));
    for (const field of [
      "contacts",
      "ethereumWallets",
      "creationBlock",
      "access",
      "createdAt",
    ] as const)
      expect(again[field]).toEqual(read[field]);
  });
});
