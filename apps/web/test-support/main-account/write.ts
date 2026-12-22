/**
 * What wrote the files beside it: run as a vitest test in apps/web/src of main at 21e146915 (before
 * #368's compaction), with COMPAT_OUT naming this directory. Kept as the record of how they were
 * made; src/main-account-compat.test.ts reads them.
 */
import { it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  createRootPhrase,
  deriveRootKeys,
  vaultKeysFromPhrase,
} from "./account-root";
import { importVaultKey, sealAccountFile } from "./account-file";
import { encodeAccountDocument, STACK } from "./account-document";
import {
  decryptVault,
  encryptVault,
  newVault,
  poolEntryOf,
  vaultWords,
} from "./storage";
import { readAccountFile } from "./private-account";
import { removeContact, upsertContact } from "./contacts";
import {
  importedKey,
  importedPhrase,
  withWallet,
  withoutWallet,
} from "./ethereum-wallets";
import { paymentAddress } from "./files";
import { h32, inFlightRecord, sampleState } from "../test-support/pool-state";

const phrase = `${"abandon ".repeat(23)}art`;
const T = 1_766_000_000_000;

it("writes what main's build saves", async () => {
  const out = process.env.COMPAT_OUT!;
  mkdirSync(out, { recursive: true });
  const key = await importVaultKey((await deriveRootKeys(phrase)).vaultKey);
  const { keys } = await vaultKeysFromPhrase(phrase);
  const storageKey = `seal:account:v1:11155111:sepolia:${keys.accountId!.toLowerCase()}`;
  const state = sampleState();
  // A payment link this account imported: seal-core's link key and its public key.
  state.notes.push({
    position: h32(0x10),
    shares: "33",
    cm: h32(0x16),
    pending: {
      recipientPk:
        "0x7bf4ccaf580edc563b3d5ebf4a00bd147c35ba804ec2d33933723df208c51cf1",
      refundPk: h32(0x14),
      rho: [1, 2, 3, 4, 5, 6, 7],
    },
    sk: [
      1444796489, 933348683, 1767919527, 788393587, 1139701283, 1054715272,
      1233423447, 1206566704,
    ],
    source: "link",
  });
  // A reclaimable payment not yet landed, with its memo.
  state.sent.push({
    kind: "pending",
    position: h32(0x10),
    shares: "41",
    cm: h32(0x35),
    pending: {
      recipientPk: h32(0x36),
      refundPk: h32(0x32),
      rho: [7, 6, 5, 4, 3, 2, 1],
    },
    memo: "0x0d0e0f",
  });
  // Finished actions: a reclaim of a sent payment, an order's cancellation, an expired payment.
  state.inFlight.push(
    {
      ...inFlightRecord(0x90, "mined"),
      operation: "reclaim",
      notes: [h32(0x30)],
    },
    {
      ...inFlightRecord(0xa0, "mined"),
      operation: "split",
      nullifiers: [h32(0x46), h32(0xa1)],
    },
    { ...inFlightRecord(0xb0, "expired"), operation: "direct" },
    { ...inFlightRecord(0xc0, "proved"), operation: "withdraw" },
  );
  // An RFQ precommitment long past its hold.
  state.requests.push({
    nonce: "0x" + "09".repeat(16),
    pre: h32(0x23),
    purpose: "rfq",
    position: h32(0x10),
    until: 1_700_000_000,
  });
  const friend = paymentAddress(
    await deriveRootKeys(`${"zoo ".repeat(23)}vote`),
  );
  const gone = paymentAddress(await deriveRootKeys(createRootPhrase()));
  let contacts = upsertContact([], friend, 11155111, "Friend", T);
  contacts = upsertContact(contacts, gone, 11155111, "Gone", T + 1);
  contacts = removeContact(
    contacts,
    contacts.find((c) => c.name === "Gone")!.id,
    T + 2,
  );
  let wallets = withWallet([], importedKey("0x" + "11".repeat(32), T));
  wallets = withWallet(
    wallets,
    importedPhrase(
      "test test test test test test test test test test test junk",
      0,
      T + 1,
    ),
  );
  wallets = withoutWallet(wallets, wallets[0].address, T + 2);
  const vault = {
    ...newVault(keys, {
      access: {
        kind: "private" as const,
        id: keys.accountId!,
        name: "Savings",
      },
      createdAt: T,
    }),
    sealWallet: state,
    contacts,
    ethereumWallets: wallets,
    creationBlock: {
      chainId: 11155111,
      deploymentId: "sepolia",
      number: 9_000_000,
      hash: h32(0x77),
    },
  };
  const encrypted = await encryptVault(vault, key);
  writeFileSync(`${out}/vault.json`, encrypted);
  const read = await decryptVault(encrypted, key);
  writeFileSync(
    `${out}/vault-read.json`,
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
  );
  // An account file: this deployment and another network's.
  const elsewhere = sampleState();
  elsewhere.chainId = "1";
  elsewhere.pool = "0x00000000000000000000000000000000000000c3";
  const document = {
    stack: STACK,
    exportedAt: T,
    name: "Savings",
    createdAt: T,
    pools: [
      poolEntryOf(vault, storageKey)!,
      {
        chainId: "1",
        pool: elsewhere.pool,
        deployment: `seal:account:v1:1:mainnet:${keys.accountId!.toLowerCase()}`,
        state: elsewhere,
        app: { contacts: [] },
      },
    ],
  };
  const text = await sealAccountFile(
    key,
    encodeAccountDocument(document as never),
  );
  writeFileSync(`${out}/account-file.json`, text);
  writeFileSync(
    `${out}/account-file-read.json`,
    JSON.stringify(
      encodeAccountDocument((await readAccountFile(text, key)).document),
    ),
  );
});
