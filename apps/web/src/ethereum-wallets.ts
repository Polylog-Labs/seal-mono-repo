/**
 * The Ethereum wallets an account keeps: ordinary accounts (EOAs) that pay gas and fund deposits.
 * The SEAL app makes and imports them, because it has no browser extension to connect; every
 * client that opens the account can list them and export their seed phrase or key.
 *
 * They are an app record of the account document (`ethereumWallets`, account-document.ts), so they
 * travel with the account: in the device vault, the account file and its backups, all encrypted
 * with the account (the file and backups open only with the 24 recovery words). Whoever can read
 * them can already spend the account itself, so keeping them there adds no one who can.
 *
 *   record = { address, kind, phrase?, index?, privateKey?, addedAt, removedAt? }
 *
 * - `derived`: made by SEAL. Its 12-word seed phrase is the BIP-85 child number `index` of the
 *   recovery words (m/83696968'/39'/0'/12'/index'), so it is a phrase of its own: exporting it
 *   to another wallet exposes nothing of the account, and the recovery words make it again with no
 *   file or backup (in SEAL, or in any BIP-85 tool). Its address is the phrase's first account.
 * - `phrase`: an imported seed phrase (12 to 24 words); its address is m/44'/60'/0'/0/index.
 * - `key`: an imported private key.
 *
 * Removing a wallet keeps a record without its secret (`removedAt`), so a copy that still has it
 * doesn't bring it back when the copies merge. Two copies merge per address by a fixed order (the
 * latest add or removal, then a removal, then a seed phrase, then the canonical JSON), so the result
 * doesn't depend on the order of the copies or on how often one is merged.
 */
import {
  HDNodeWallet,
  Mnemonic,
  Wallet,
  computeHmac,
  getAddress,
  getBytes,
} from "ethers";
import { canonical, type Json } from "./account-codec";
import { en } from "../../shared/i18n/core";

export type EthereumWalletKind = "derived" | "phrase" | "key";
export interface EthereumWalletRecord {
  /** Checksummed. */
  address: string;
  kind: EthereumWalletKind;
  /** The seed phrase: `derived` and `phrase` wallets, while kept. */
  phrase?: string;
  /** `derived`: the BIP-85 child number; `phrase`: the account number on m/44'/60'/0'/0/index. */
  index?: number;
  /** `key` wallets, while kept: 0x and 64 lowercase hex digits. */
  privateKey?: string;
  addedAt: number;
  /** Removed from the account: the record keeps no secret. */
  removedAt?: number;
}

const KINDS: readonly string[] = ["derived", "phrase", "key"];
/** More than anyone keeps; a bound on what a copy can make a device hold. */
const MOST = 200;
/**
 * Merges never drop a kept wallet (its secret may be in no other place), so a list past MOST holds
 * kept wallets only (`mergeEthereumWallets`). Above what MAX_ACCOUNT_BYTES can hold of them.
 */
const MOST_KEPT = 100_000;
const MAX_INDEX = 1_000_000;
const KEY = /^0x[0-9a-f]{64}$/;
const ethereumPath = (index: number) => `m/44'/60'/0'/0/${index}`;

// ---------------------------------------------------------------------------------- reading

/** Any BIP39 phrase of 12 to 24 English words, checksum included, as one spaced lowercase line. */
export function readSeedPhrase(text: string): string {
  const phrase = text
    .normalize("NFKD")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean)
    .join(" ");
  const count = phrase ? phrase.split(" ").length : 0;
  if (![12, 15, 18, 21, 24].includes(count))
    throw new Error(
      en`A seed phrase has 12, 15, 18, 21 or 24 words. This one has ${count}.`,
    );
  if (!Mnemonic.isValidMnemonic(phrase))
    throw new Error(
      en(
        "These words aren’t a valid seed phrase. Check each word and its order.",
      ),
    );
  return phrase;
}

const validIndex = (index: unknown): index is number =>
  Number.isSafeInteger(index) &&
  (index as number) >= 0 &&
  (index as number) <= MAX_INDEX;

/** The wallet at account `index` (from 0) of a seed phrase. */
export function walletFromPhrase(text: string, index = 0): HDNodeWallet {
  if (!validIndex(index))
    throw new Error(en("Choose an account number from 1."));
  return HDNodeWallet.fromPhrase(
    readSeedPhrase(text),
    undefined,
    ethereumPath(index),
  );
}

/** A 32-byte private key, as 64 hex digits with or without 0x. */
export function walletFromKey(text: string): Wallet {
  const hex = text.trim().replace(/^0x/i, "");
  if (!/^[0-9a-f]{64}$/i.test(hex))
    throw new Error(en("A private key is 64 hexadecimal characters."));
  try {
    return new Wallet(`0x${hex.toLowerCase()}`);
  } catch {
    throw new Error(en("This private key isn’t valid."));
  }
}

/**
 * BIP-85's 12-word seed phrase number `index` of a root: HMAC-SHA512 keyed "bip-entropy-from-k"
 * of the private key at m/83696968'/39'/0'/12'/index', its first 16 bytes as BIP39 entropy.
 * `root` is the BIP32 master node (`HDNodeWallet.fromSeed` of the recovery words' seed).
 */
export function bip85Phrase(root: HDNodeWallet, index: number): string {
  if (root.depth !== 0 || !validIndex(index))
    throw new Error("BIP-85 derives from a master key.");
  const child = root.derivePath(`m/83696968'/39'/0'/12'/${index}'`);
  const entropy = getBytes(
    computeHmac(
      "sha512",
      new TextEncoder().encode("bip-entropy-from-k"),
      child.privateKey,
    ),
  ).slice(0, 16);
  try {
    return Mnemonic.fromEntropy(entropy).phrase;
  } finally {
    entropy.fill(0);
  }
}

// ---------------------------------------------------------------------------------- records

/** A copy's records, checked: a copy holding one that doesn't hold together is refused. */
export function readEthereumWallets(
  value: unknown,
): EthereumWalletRecord[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MOST_KEPT) damaged();
  const seen = new Set<string>();
  const records = value.map((item) => {
    const record = readRecord(item);
    const key = record.address.toLowerCase();
    if (seen.has(key)) damaged();
    seen.add(key);
    return record;
  });
  if (records.length > MOST && records.some((r) => r.removedAt !== undefined))
    damaged();
  return records;
}

function readRecord(value: unknown): EthereumWalletRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) damaged();
  const record = value as Record<string, unknown>;
  const allowed = [
    "address",
    "kind",
    "phrase",
    "index",
    "privateKey",
    "addedAt",
    "removedAt",
  ];
  if (Object.keys(record).some((key) => !allowed.includes(key))) damaged();
  const { address, kind, phrase, index, privateKey, addedAt, removedAt } =
    record;
  const time = (t: unknown) => Number.isSafeInteger(t) && (t as number) > 0;
  if (
    typeof address !== "string" ||
    !/^0x[0-9a-fA-F]{40}$/.test(address) ||
    typeof kind !== "string" ||
    !KINDS.includes(kind) ||
    !time(addedAt) ||
    (removedAt !== undefined && !time(removedAt)) ||
    (index !== undefined && !validIndex(index)) ||
    (phrase !== undefined &&
      (typeof phrase !== "string" || phrase.length > 300)) ||
    (privateKey !== undefined &&
      (typeof privateKey !== "string" || !KEY.test(privateKey)))
  )
    damaged();
  const removed = removedAt !== undefined;
  const secret =
    kind === "key"
      ? privateKey !== undefined && phrase === undefined
      : phrase !== undefined && privateKey === undefined;
  // A kept wallet holds its secret; a removed one holds none.
  if (removed ? phrase !== undefined || privateKey !== undefined : !secret)
    damaged();
  if (kind !== "key" && !removed && index === undefined) damaged();
  if (kind === "key" && index !== undefined) damaged();
  return defined({
    address: getAddress(address as string),
    kind: kind as EthereumWalletKind,
    phrase: phrase as string | undefined,
    index: index as number | undefined,
    privateKey: privateKey as string | undefined,
    addedAt: addedAt as number,
    removedAt: removedAt as number | undefined,
  });
}

function damaged(): never {
  throw new Error("This account copy holds Ethereum wallets that are damaged.");
}

const defined = <T extends object>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, x]) => x !== undefined),
  ) as T;

/** The wallets an account keeps now, oldest first. */
export const keptWallets = (records: EthereumWalletRecord[] | undefined) =>
  (records ?? []).filter((record) => record.removedAt === undefined);

/** Only new additions are capped. Opening, upgrading or merging a backup must never drop an address. */
export const EOA_LIMIT = 3;

export function walletLimitReached(
  records: EthereumWalletRecord[] | undefined,
) {
  return keptWallets(records).length >= EOA_LIMIT;
}

export const walletLimitMessage = () =>
  en("Remove an address before adding another.");

/** Two copies' records, joined (see the module comment). */
export function mergeEthereumWallets(
  first: EthereumWalletRecord[] | undefined,
  second: EthereumWalletRecord[] | undefined,
): EthereumWalletRecord[] | undefined {
  if (!first && !second) return undefined;
  const byAddress = new Map<string, EthereumWalletRecord>();
  for (const record of [...(first ?? []), ...(second ?? [])]) {
    const key = record.address.toLowerCase();
    const held = byAddress.get(key);
    byAddress.set(key, held && prefer(held, record) ? held : record);
  }
  return withinLimit([...byAddress.values()])
    .sort(
      (a, b) =>
        a.addedAt - b.addedAt ||
        a.address.toLowerCase().localeCompare(b.address.toLowerCase()),
    )
    .map((record) => structuredClone(record));
}

/**
 * At most MOST records, as `readEthereumWallets` reads them, so any two copies merge: the removals
 * removed longest ago go first. A kept wallet never goes. A removal that goes may let an older copy
 * bring its wallet back.
 */
function withinLimit(records: EthereumWalletRecord[]) {
  if (records.length <= MOST) return records;
  const removals = records
    .filter((record) => record.removedAt !== undefined)
    .sort(
      (a, b) =>
        b.removedAt! - a.removedAt! ||
        a.address.toLowerCase().localeCompare(b.address.toLowerCase()),
    );
  const kept = records.filter((record) => record.removedAt === undefined);
  // Past MOST only when the kept wallets alone pass it: then no removal stays.
  return [...kept, ...removals.slice(0, Math.max(0, MOST - kept.length))];
}

/** Whether `a` wins over `b`: a total order, so the join is the same either way round. */
function prefer(a: EthereumWalletRecord, b: EthereumWalletRecord) {
  const at = (r: EthereumWalletRecord) => Math.max(r.addedAt, r.removedAt ?? 0);
  if (at(a) !== at(b)) return at(a) > at(b);
  const removed = (r: EthereumWalletRecord) => r.removedAt !== undefined;
  if (removed(a) !== removed(b)) return removed(a);
  const phrase = (r: EthereumWalletRecord) => r.phrase !== undefined;
  if (phrase(a) !== phrase(b)) return phrase(a);
  return canonical(a as unknown as Json) <= canonical(b as unknown as Json);
}

/** User-initiated creation and import share a limit. Re-importing an active address cannot
 * replace a derived record with an imported key and lose its HD index. An address added again is
 * dated after its removal, which would win the next merge if the clock was set back since. */
export function withWallet(
  records: EthereumWalletRecord[] | undefined,
  record: EthereumWalletRecord,
): EthereumWalletRecord[] {
  const saved = keptWallets(records).find(
    (held) => held.address.toLowerCase() === record.address.toLowerCase(),
  );
  if (saved?.kind === "derived" && record.kind !== "derived")
    throw new Error(en("This address is already saved."));
  if (!saved && walletLimitReached(records))
    throw new Error(walletLimitMessage());
  const same = (held: EthereumWalletRecord) =>
    held.address.toLowerCase() === record.address.toLowerCase();
  const removedAt = records?.find(same)?.removedAt ?? 0;
  return withinLimit([
    ...(records ?? []).filter((held) => !same(held)),
    { ...record, addedAt: Math.max(record.addedAt, removedAt + 1) },
  ]);
}

/** `records` with the wallet at `address` removed: its secret gone, its address remembered (within
 * `withinLimit`). */
export function withoutWallet(
  records: EthereumWalletRecord[] | undefined,
  address: string,
  now = Date.now(),
): EthereumWalletRecord[] {
  return withinLimit(
    (records ?? []).map((record) =>
      record.address.toLowerCase() !== address.toLowerCase() ||
      record.removedAt !== undefined
        ? record
        : defined({
            address: record.address,
            kind: record.kind,
            // A derived wallet's number stays taken, so the next new wallet is a new one.
            index: record.kind === "derived" ? record.index : undefined,
            addedAt: record.addedAt,
            removedAt: Math.max(now, record.addedAt + 1),
          }),
    ),
  );
}

/** The BIP-85 number of the next new wallet: one no record of the account has used. */
export function nextDerivedIndex(records: EthereumWalletRecord[] | undefined) {
  const used = (records ?? [])
    .filter((record) => record.kind === "derived")
    .map((record) => record.index ?? 0);
  return used.length ? Math.max(...used) + 1 : 0;
}

/** A new wallet of the account: BIP-85 child `index` of its recovery words. */
export function derivedWallet(
  recoveryWords: string,
  index: number,
  now = Date.now(),
): EthereumWalletRecord {
  const root = HDNodeWallet.fromSeed(
    Mnemonic.fromPhrase(recoveryWords).computeSeed(),
  );
  const phrase = bip85Phrase(root, index);
  return {
    address: walletFromPhrase(phrase, 0).address,
    kind: "derived",
    phrase,
    index,
    addedAt: now,
  };
}

/** An imported seed phrase's wallet at account `index` (from 0). */
export function importedPhrase(
  text: string,
  index: number,
  now = Date.now(),
): EthereumWalletRecord {
  const wallet = walletFromPhrase(text, index);
  return {
    address: wallet.address,
    kind: "phrase",
    phrase: wallet.mnemonic!.phrase,
    index,
    addedAt: now,
  };
}

/** An imported private key's wallet. */
export function importedKey(
  text: string,
  now = Date.now(),
): EthereumWalletRecord {
  const wallet = walletFromKey(text);
  return {
    address: wallet.address,
    kind: "key",
    privateKey: wallet.privateKey,
    addedAt: now,
  };
}

/** The key that signs for a kept wallet, checked against its address. */
export function signingKey(
  record: EthereumWalletRecord,
): Wallet | HDNodeWallet {
  if (record.removedAt !== undefined)
    throw new Error(en("This wallet was removed from the account."));
  const wallet =
    record.kind === "key"
      ? walletFromKey(record.privateKey!)
      : walletFromPhrase(
          record.phrase!,
          record.kind === "derived" ? 0 : (record.index ?? 0),
        );
  if (wallet.address.toLowerCase() !== record.address.toLowerCase())
    throw new Error(en("This wallet’s keys don’t match its address."));
  return wallet;
}

/** What exports a kept wallet to another app: its seed phrase, when it has one, and its key. */
export function walletExport(record: EthereumWalletRecord): {
  phrase?: string;
  /** The account number another wallet shows it as (from 1). */
  accountNumber?: number;
  privateKey: string;
} {
  const wallet = signingKey(record);
  return record.kind === "key"
    ? { privateKey: wallet.privateKey }
    : {
        phrase: record.phrase,
        accountNumber:
          (record.kind === "derived" ? 0 : (record.index ?? 0)) + 1,
        privateKey: wallet.privateKey,
      };
}

/** The actual child index, independent of display order and removed addresses. */
export function walletName(
  record: Pick<EthereumWalletRecord, "kind" | "index">,
) {
  if (record.kind === "derived")
    return en`Transparent EOA · HD/${record.index}`;
  if (record.kind === "phrase") return en`Imported wallet · HD/${record.index}`;
  return en("Imported key");
}
