import { describe, expect, it } from "vitest";
import { HDNodeWallet, getAddress } from "ethers";
import {
  bip85Phrase,
  derivedWallet,
  importedKey,
  importedPhrase,
  keptWallets,
  mergeEthereumWallets,
  nextDerivedIndex,
  readEthereumWallets,
  walletExport,
  walletFromKey,
  walletFromPhrase,
  walletName,
  withWallet,
  withoutWallet,
  type EthereumWalletRecord,
} from "./ethereum-wallets";
import {
  checkVault,
  newVault,
  poolEntryOf,
  vaultOfEntry,
  vaultWords,
} from "./storage";
import { vaultKeysFromPhrase } from "./account-root";
import {
  importVaultKey,
  openAccountFile,
  parseSealedAccountFile,
  sealAccountFile,
} from "./account-file";
import {
  STACK,
  encodeAccountDocument,
  readAccountDocument,
} from "./account-document";
import { mergeAccountVault } from "./storage";

// Hardhat's public test phrase and keys: known addresses, never funded on a real chain.
const PHRASE = "test test test test test test test test test test test junk";
const FIRST = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const SECOND = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const FIRST_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const SECOND_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const WORDS = `${"abandon ".repeat(23)}art`;

describe("reading what the person types", () => {
  it("reads a seed phrase at the standard path, account by account, as other wallets do", () => {
    expect(walletFromPhrase(PHRASE).address).toBe(FIRST);
    expect(walletFromPhrase(` 1. ${PHRASE.toUpperCase()}\n`, 1).address).toBe(
      SECOND,
    );
    expect(() => walletFromPhrase("test test test")).toThrow("This one has 3.");
    expect(() => walletFromPhrase(PHRASE.replace(/junk$/, "test"))).toThrow(
      "valid seed phrase",
    );
    expect(() => walletFromPhrase(PHRASE, -1)).toThrow("account number");
  });

  it("reads a private key with or without 0x, and nothing else", () => {
    expect(walletFromKey(FIRST_KEY).address).toBe(FIRST);
    expect(
      walletFromKey(` ${FIRST_KEY.slice(2).toUpperCase()} `).privateKey,
    ).toBe(FIRST_KEY);
    expect(() => walletFromKey(FIRST_KEY.slice(0, 40))).toThrow("64");
    expect(() => walletFromKey(`0x${"0".repeat(64)}`)).toThrow("isn’t valid");
  });
});

describe("a new wallet", () => {
  it("derives BIP-85's 12-word child phrase, as the specification's test vector gives it", () => {
    const root = HDNodeWallet.fromExtendedKey(
      "xprv9s21ZrQH143K2LBWUUQRFXhucrQqBpKdRRxNVq2zBqsx8HVqFk2uYo8kmbaLLHRdqtQpUm98uKfu3vca1LqdGhUtyoFnCNkfmXRyPXLjbKb",
    ) as HDNodeWallet;
    expect(bip85Phrase(root, 0)).toBe(
      "girl mad pet galaxy egg matter matrix prison refuse sense ordinary nose",
    );
    expect(() => bip85Phrase(root.deriveChild(0), 0)).toThrow("master");
  });

  it("has a phrase of its own that the recovery words make again, and never the words", () => {
    const first = derivedWallet(WORDS, 0, 10);
    expect(derivedWallet(WORDS, 0, 99)).toMatchObject({
      address: first.address,
      phrase: first.phrase,
    });
    expect(first.phrase!.split(" ")).toHaveLength(12);
    expect(WORDS).not.toContain(
      first.phrase!.split(" ")[0] + " " + first.phrase!.split(" ")[1],
    );
    expect(first.address).toBe(walletFromPhrase(first.phrase!).address);
    // Not the words' own first Ethereum account: that would export the account's words.
    expect(first.address).not.toBe(walletFromPhrase(WORDS).address);
    const second = derivedWallet(WORDS, 1, 11);
    expect(second.address).not.toBe(first.address);
    expect(derivedWallet(`${"zoo ".repeat(23)}vote`, 0).address).not.toBe(
      first.address,
    );
  });

  it("takes the next number no record used, removed ones included", () => {
    let records = withWallet([], derivedWallet(WORDS, 0, 1));
    records = withWallet(records, importedKey(FIRST_KEY, 2));
    expect(nextDerivedIndex(records)).toBe(1);
    records = withoutWallet(records, records[0].address, 3);
    expect(nextDerivedIndex(records)).toBe(1);
    records = withWallet(records, derivedWallet(WORDS, 1, 4));
    expect(walletName(records[2])).toBe("Transparent EOA · HD/1");
    expect(walletName(records[1])).toBe("Imported key");
    expect(walletName(importedPhrase(PHRASE, 7))).toBe(
      "Imported wallet · HD/7",
    );
  });
});

describe("the account's records", () => {
  it("caps active addresses across origins without limiting restores or reusing HD numbers", () => {
    const zero = derivedWallet(WORDS, 0, 1);
    const first = derivedWallet(WORDS, 1, 2);
    const three = [zero, first, importedKey(FIRST_KEY, 3)];
    const more = derivedWallet(WORDS, 2, 4);
    expect(() => withWallet(three, more)).toThrow("Remove an address");
    expect(() => withWallet(three, importedPhrase(PHRASE, 1))).toThrow(
      "Remove an address",
    );
    expect(() => withWallet(three, importedKey(SECOND_KEY))).toThrow(
      "Remove an address",
    );
    expect(() =>
      withWallet([zero], importedKey(walletExport(zero).privateKey)),
    ).toThrow("already saved");
    const next = withWallet(withoutWallet(three, zero.address, 5), more);
    expect(keptWallets(next)).toEqual([first, three[2], more]);
    expect(walletName(keptWallets(next)[0])).toBe("Transparent EOA · HD/1");
    expect(nextDerivedIndex(next)).toBe(3);
    const restored = readEthereumWallets(mergeEthereumWallets(three, [more]));
    expect(keptWallets(restored)).toHaveLength(4);
    expect(() => withWallet(restored, importedKey(SECOND_KEY))).toThrow(
      "Remove an address",
    );
  });
  it("are refused when one doesn't hold together", () => {
    const kept = importedPhrase(PHRASE, 0, 5);
    expect(
      readEthereumWallets([{ ...kept, address: FIRST.toLowerCase() }]),
    ).toEqual([kept]);
    for (const broken of [
      { ...kept, phrase: undefined },
      { ...kept, removedAt: 6 },
      { ...kept, privateKey: FIRST_KEY },
      { ...kept, index: -1 },
      { ...kept, extra: true },
      { ...importedKey(FIRST_KEY, 5), privateKey: FIRST_KEY.toUpperCase() },
      { ...importedKey(FIRST_KEY, 5), index: 0 },
      { ...kept, kind: "recovery" },
      { ...kept, addedAt: 0 },
    ])
      expect(() => readEthereumWallets([broken])).toThrow("damaged");
    expect(() => readEthereumWallets([kept, kept])).toThrow("damaged");
    expect(() => readEthereumWallets({})).toThrow("damaged");
    expect(readEthereumWallets(undefined)).toBeUndefined();
  });

  it("forget a removed wallet's secret but remember its address", () => {
    const records = withWallet([], importedKey(FIRST_KEY, 1));
    const [removed] = withoutWallet(records, FIRST.toLowerCase(), 7);
    expect(removed).toEqual({
      address: FIRST,
      kind: "key",
      addedAt: 1,
      removedAt: 7,
    });
    expect(keptWallets([removed])).toEqual([]);
    expect(readEthereumWallets([removed])).toEqual([removed]);
  });

  it("keep a key added again after a removal dated by a clock that ran ahead", () => {
    const removed = withoutWallet([importedKey(FIRST_KEY, 1)], FIRST, 100);
    const again = withWallet(removed, importedKey(FIRST_KEY, 10));
    expect(keptWallets(mergeEthereumWallets(again, removed))).toEqual([
      { ...importedKey(FIRST_KEY, 10), addedAt: 101 },
    ]);
  });

  it("merge the same whichever copy is first, and a merge again changes nothing", () => {
    const a = withWallet(
      withWallet([], importedKey(FIRST_KEY, 1)),
      importedPhrase(PHRASE, 1, 2),
    );
    // Another device removed the key after it was added, and made a wallet.
    const b = withWallet(
      withoutWallet(a, FIRST, 3),
      derivedWallet(WORDS, 0, 4),
    );
    const ab = mergeEthereumWallets(a, b)!;
    expect(mergeEthereumWallets(b, a)).toEqual(ab);
    expect(mergeEthereumWallets(ab, a)).toEqual(ab);
    expect(mergeEthereumWallets(ab, b)).toEqual(ab);
    expect(keptWallets(ab).map((r) => r.address)).toEqual([
      SECOND,
      b[2].address,
    ]);
    // Added again later: it is back.
    const again = withWallet(a, importedKey(FIRST_KEY, 9));
    expect(
      keptWallets(mergeEthereumWallets(b, again)).map((r) => r.address),
    ).toContain(FIRST);
    // At the same moment a removal wins, then the copy with a seed phrase.
    const phrase = importedPhrase(PHRASE, 0, 5);
    const key: EthereumWalletRecord = importedKey(FIRST_KEY, 5);
    expect(mergeEthereumWallets([key], [phrase])).toEqual([phrase]);
    expect(mergeEthereumWallets([phrase], [key])).toEqual([phrase]);
    const gone: EthereumWalletRecord = {
      address: FIRST,
      kind: "phrase",
      addedAt: 1,
      removedAt: 5,
    };
    expect(mergeEthereumWallets([phrase], [gone])).toEqual([gone]);
    expect(mergeEthereumWallets([gone], [phrase])).toEqual([gone]);
    // A removal is never dated before the add it removes.
    expect(withoutWallet([phrase], FIRST, 4)[0].removedAt).toBe(6);
    expect(mergeEthereumWallets(undefined, undefined)).toBeUndefined();
  });
});

describe("merging copies past what a copy holds (#377)", () => {
  const removal = (n: number): EthereumWalletRecord => ({
    address: getAddress("0x" + n.toString(16).padStart(40, "0")),
    kind: "key",
    addedAt: 1,
    removedAt: 10 + n,
  });
  const key = (n: number) => "0x" + n.toString(16).padStart(64, "0");

  it("drops the oldest removals, so the result reads back, and never a kept wallet", () => {
    const a = Array.from({ length: 150 }, (_, i) => removal(1 + i));
    const b = Array.from({ length: 150 }, (_, i) => removal(1000 + i));
    const kept = importedKey(FIRST_KEY, 2);
    const merged = mergeEthereumWallets([...a, kept], b)!;
    expect(merged).toHaveLength(200);
    // Before: 301 records, which readEthereumWallets calls damaged.
    expect(readEthereumWallets(merged)).toEqual(merged);
    expect(keptWallets(merged)).toEqual([kept]);
    expect(mergeEthereumWallets(b, [...a, kept])).toEqual(merged);
    const left = merged.flatMap((r) => (r.removedAt ? [r.removedAt] : []));
    expect(Math.min(...left)).toBe(112);
  });

  it("reads back after a wallet is removed from a list past 200", () => {
    const kept = Array.from({ length: 201 }, (_, i) =>
      importedKey(key(i + 1), 2),
    );
    // Before: 200 kept wallets and a removal, which readEthereumWallets calls damaged.
    const left = withoutWallet(kept, kept[0].address, 3);
    expect(readEthereumWallets(left)).toEqual(kept.slice(1));
    // The same with an address added to 200 removals: the oldest one goes.
    const removals = Array.from({ length: 200 }, (_, i) => removal(i + 1));
    const added = importedKey(FIRST_KEY, 2);
    const more = withWallet(removals, added);
    expect(readEthereumWallets(more)).toEqual(more);
    expect(more).toHaveLength(200);
    expect(keptWallets(more)).toEqual([added]);
  });

  it("keeps every kept wallet past 200, and then no removal", () => {
    const kept = Array.from({ length: 201 }, (_, i) =>
      importedKey(key(i + 1), 2),
    );
    const merged = mergeEthereumWallets(kept, [removal(1)])!;
    expect(keptWallets(merged)).toHaveLength(201);
    expect(merged).toHaveLength(201);
    expect(readEthereumWallets(merged)).toEqual(merged);
    expect(() => readEthereumWallets([...kept, removal(1)])).toThrow("damaged");
  });
});

describe("exporting", () => {
  it("gives a wallet's own phrase and its account number, or its key alone", () => {
    const made = derivedWallet(WORDS, 2, 1);
    expect(walletExport(made)).toEqual({
      phrase: made.phrase,
      accountNumber: 1,
      privateKey: walletFromPhrase(made.phrase!).privateKey,
    });
    expect(walletExport(importedPhrase(PHRASE, 1, 1))).toEqual({
      phrase: PHRASE,
      accountNumber: 2,
      privateKey: SECOND_KEY,
    });
    expect(walletExport(importedKey(FIRST_KEY, 1))).toEqual({
      privateKey: FIRST_KEY,
    });
    expect(() =>
      walletExport({ ...importedKey(FIRST_KEY, 1), address: SECOND }),
    ).toThrow("don’t match");
    expect(() =>
      walletExport(withoutWallet([importedKey(FIRST_KEY, 1)], FIRST, 2)[0]),
    ).toThrow("removed");
  });

  it("works from an account file the app saved and the website opens with the words", async () => {
    const { root, keys } = await vaultKeysFromPhrase(WORDS);
    const appVault = newVault(keys, {
      access: { kind: "private", id: keys.accountId!, name: "Mac" },
      createdAt: 1,
    });
    const made = derivedWallet(vaultWords(appVault), 0, 2);
    appVault.ethereumWallets = withWallet(
      withWallet([made], importedKey(FIRST_KEY, 3)),
      importedPhrase(PHRASE, 1, 4),
    );
    const pool = "0x00000000000000000000000000000000000000c0";
    const entry = poolEntryOf(appVault, "sepolia", {
      chainId: 11155111,
      pool,
    })!;
    const vaultKey = await importVaultKey(new Uint8Array(root.vaultKey));
    const file = await sealAccountFile(
      vaultKey,
      encodeAccountDocument({ stack: STACK, exportedAt: 5, pools: [entry] }),
    );
    expect(file).not.toContain("junk");

    // The website: the words open the file, and its vault holds the wallets.
    const { root: again, keys: webKeys } = await vaultKeysFromPhrase(WORDS);
    const document = readAccountDocument(
      await openAccountFile(
        parseSealedAccountFile(file),
        await importVaultKey(new Uint8Array(again.vaultKey)),
      ),
    );
    const webVault = checkVault(
      vaultOfEntry(
        newVault(webKeys, {
          access: { kind: "private", id: webKeys.accountId!, name: "Web" },
          createdAt: 6,
        }),
        document.pools[0],
      ),
    );
    expect(webVault.ethereumWallets).toEqual(appVault.ethereumWallets);
    expect(walletExport(webVault.ethereumWallets![0]).phrase).toBe(made.phrase);
    expect(walletExport(webVault.ethereumWallets![2]).privateKey).toBe(
      SECOND_KEY,
    );

    // Merged into a device that already has the account: nothing is lost either way.
    const merged = mergeAccountVault(
      { ...webVault, ethereumWallets: undefined },
      webVault,
    );
    expect(merged.ethereumWallets).toEqual(appVault.ethereumWallets);
  });
});
