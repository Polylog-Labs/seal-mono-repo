/**
 * The SEAL app's own Ethereum wallet. The app has no browser extensions, so "Connect wallet" uses
 * a wallet that lives in the app: made from the account's recovery words, or imported from a seed
 * phrase or a private key. It pays gas and funds deposits like any connected wallet: it is an
 * EIP-1193 provider (`appWalletProvider`), so `wallet.ts` connects it as it connects an extension.
 *
 * Where the keys are:
 * - From the recovery words: nothing is stored. The key is derived again at each unlock, at the
 *   standard Ethereum path m/44'/60'/0'/0/n, so the 24 words restore it anywhere (another wallet
 *   that imports them shows the same address). SEAL derives none of its own keys on that path.
 * - Imported: the phrase or key, encrypted (AES-GCM) with the account's at-rest key, the one that
 *   encrypts the account in this device's storage (`Session.encryptionKey`), and kept in this
 *   device's local storage only, never in the account file or a backup. Clearing the account data
 *   removes it with every other `seal:` key.
 *
 * The keys are in memory only while the account is unlocked; locking closes every provider. The
 * app's own code is the only code that can reach them, and every transaction it sends has passed
 * SEAL's review first, so there is no separate wallet pop-up.
 */
import {
  HDNodeWallet,
  Mnemonic,
  Wallet,
  getAddress,
  getBytes,
  isHexString,
  type Provider,
  type TransactionRequest,
  type TypedDataField,
} from "ethers";
import type { InjectedProvider, InjectedWallet } from "./injected-wallets";
import { en } from "../../shared/i18n/core";

export type AppWalletKind = "recovery" | "phrase" | "key";
export type AppWalletRecord = {
  address: string;
  kind: AppWalletKind;
  /** The account number on the path m/44'/60'/0'/0/index, for words and phrases. */
  index?: number;
  /** The phrase or key, encrypted: imported wallets only. */
  sealed?: { iv: string; data: string };
};
type Signing = Wallet | HDNodeWallet;
export type AppWallet = AppWalletRecord & {
  /** For `connectInjected` and the connection pill. */
  injected: InjectedWallet & { provider: AppWalletProvider };
};

const PREFIX = "seal:app-wallets:v1:";
const utf8 = (text: string) => new TextEncoder().encode(text);
const ID = "app:";
const path = (index: number) => `m/44'/60'/0'/0/${index}`;

// ---------------------------------------------------------------------------------------------
// Reading what the person typed.

/** Any BIP39 phrase of 12 to 24 English words, checksum included. */
export function walletFromPhrase(text: string, index = 0): HDNodeWallet {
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
  if (!Number.isSafeInteger(index) || index < 0 || index > 1_000_000)
    throw new Error(en("Choose an account number from 1."));
  return HDNodeWallet.fromPhrase(phrase, undefined, path(index));
}

/** A 32-byte private key, as 64 hex digits with or without 0x. */
export function walletFromKey(text: string): Wallet {
  const hex = text.trim().replace(/^0x/i, "");
  if (!/^[0-9a-f]{64}$/i.test(hex))
    throw new Error(en("A private key is 64 hexadecimal characters."));
  try {
    return new Wallet(`0x${hex}`);
  } catch {
    throw new Error(en("This private key isn’t valid."));
  }
}

// ---------------------------------------------------------------------------------------------
// Keeping them.

const storageKey = (account: string) => `${PREFIX}${account.toLowerCase()}`;

export function savedWallets(account: string): AppWalletRecord[] {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(account)) ?? "[]");
    return Array.isArray(saved)
      ? saved.filter(
          (record): record is AppWalletRecord =>
            typeof record?.address === "string" &&
            ["recovery", "phrase", "key"].includes(record.kind),
        )
      : [];
  } catch {
    return [];
  }
}

function keep(account: string, records: AppWalletRecord[]) {
  localStorage.setItem(storageKey(account), JSON.stringify(records));
}

const aad = (account: string, address: string) =>
  utf8(`seal-app-wallet:v1:${account.toLowerCase()}:${address.toLowerCase()}`);

async function seal(
  key: CryptoKey,
  account: string,
  address: string,
  secret: string,
) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(account, address) },
    key,
    utf8(secret),
  );
  return { iv: base64(iv), data: base64(new Uint8Array(data)) };
}

async function unseal(
  key: CryptoKey,
  account: string,
  record: AppWalletRecord,
): Promise<string> {
  const { iv, data } = record.sealed!;
  const plain = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: bytes(iv),
      additionalData: aad(account, record.address),
    },
    key,
    bytes(data),
  );
  return new TextDecoder().decode(plain);
}

const base64 = (value: Uint8Array) => btoa(String.fromCharCode(...value));
const bytes = (value: string) =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

/** What an open account offers to open its wallets: the at-rest key and, for derived ones, the words. */
export type WalletAccess = {
  /** The account these wallets belong to (`Session.address`). */
  account: string;
  encryptionKey: CryptoKey;
  /** The account's 24 recovery words, read only when a wallet is derived from them. */
  words: () => Promise<string>;
};

/**
 * Adds a wallet to the account and returns it, open. One already kept at the same address is
 * replaced, so importing it again updates how it is kept.
 */
export async function addWallet(
  access: WalletAccess,
  chainId: number,
  rpc: () => Provider,
  added:
    | { kind: "recovery"; index: number }
    | { kind: "phrase"; phrase: string; index: number }
    | { kind: "key"; key: string },
): Promise<AppWallet> {
  let signing: Signing;
  let record: AppWalletRecord;
  if (added.kind === "key") {
    signing = walletFromKey(added.key);
    record = {
      address: signing.address,
      kind: "key",
      sealed: await seal(
        access.encryptionKey,
        access.account,
        signing.address,
        signing.privateKey,
      ),
    };
  } else {
    const phrase =
      added.kind === "recovery" ? await access.words() : added.phrase;
    signing = walletFromPhrase(phrase, added.index);
    record = {
      address: signing.address,
      kind: added.kind,
      index: added.index,
      ...(added.kind === "phrase"
        ? {
            sealed: await seal(
              access.encryptionKey,
              access.account,
              signing.address,
              signing.mnemonic!.phrase,
            ),
          }
        : {}),
    };
  }
  const others = savedWallets(access.account).filter(
    (saved) => saved.address.toLowerCase() !== record.address.toLowerCase(),
  );
  keep(access.account, [...others, record]);
  return opened(record, signing, chainId, rpc);
}

export function removeWallet(account: string, address: string) {
  keep(
    account,
    savedWallets(account).filter(
      (saved) => saved.address.toLowerCase() !== address.toLowerCase(),
    ),
  );
}

/** Every wallet the account keeps, open; one that can't be opened is left out, not removed. */
export async function openWallets(
  access: WalletAccess,
  chainId: number,
  rpc: () => Provider,
): Promise<AppWallet[]> {
  const records = savedWallets(access.account);
  let words: string | undefined;
  const open: AppWallet[] = [];
  for (const record of records)
    try {
      let signing: Signing;
      if (record.kind === "key")
        signing = walletFromKey(
          await unseal(access.encryptionKey, access.account, record),
        );
      else {
        const phrase =
          record.kind === "recovery"
            ? (words ??= await access.words())
            : await unseal(access.encryptionKey, access.account, record);
        signing = walletFromPhrase(phrase, record.index ?? 0);
      }
      if (signing.address.toLowerCase() !== record.address.toLowerCase())
        continue;
      open.push(opened(record, signing, chainId, rpc));
    } catch {
      /* Kept as it is: a later unlock may open it. */
    }
  return open;
}

function opened(
  record: AppWalletRecord,
  signing: Signing,
  chainId: number,
  rpc: () => Provider,
): AppWallet {
  return {
    kind: record.kind,
    index: record.index,
    address: getAddress(record.address),
    injected: {
      id: `${ID}${record.address.toLowerCase()}`,
      name: walletName(record),
      provider: appWalletProvider(signing, chainId, rpc),
    },
  };
}

export const isAppWallet = (providerId?: string) =>
  !!providerId?.startsWith(ID);

export function walletName(record: Pick<AppWalletRecord, "kind" | "index">) {
  const number = (record.index ?? 0) + 1;
  return record.kind === "recovery"
    ? number === 1
      ? en("SEAL wallet")
      : en`SEAL wallet ${number}`
    : record.kind === "phrase"
      ? en("Imported wallet")
      : en("Imported key");
}

// ---------------------------------------------------------------------------------------------
// The provider.

export type AppWalletProvider = InjectedProvider & {
  /** Drops the key: every later request fails until the account opens the wallet again. */
  close: () => void;
};

const failure = (code: number, message: string) =>
  Object.assign(new Error(message), { code });

/** Hex quantity or decimal string, as a wallet request carries it. */
const quantity = (value: unknown) =>
  value === undefined || value === null ? undefined : BigInt(value as string);

/**
 * EIP-1193 over a local key: accounts and the chain from here, signing here, reads and the
 * signed transaction through `rpc` (the account's RPC settings).
 */
export function appWalletProvider(
  key: Signing,
  chainId: number,
  rpc: () => Provider,
): AppWalletProvider {
  let signing: Signing | undefined = key;
  const address = key.address;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const own = (from: unknown) => {
    if (
      typeof from === "string" &&
      from.toLowerCase() !== address.toLowerCase()
    )
      throw failure(4100, "This wallet signs only for its own address.");
  };
  const current = () => {
    if (!signing)
      throw failure(4100, en("Unlock your account to use its wallet."));
    return signing;
  };
  const chainHex = `0x${chainId.toString(16)}`;
  return {
    async request({
      method,
      params = [],
    }: {
      method: string;
      params?: unknown[] | object;
    }) {
      const args = Array.isArray(params) ? params : [params];
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return signing ? [address] : [];
        case "eth_chainId":
          return chainHex;
        case "net_version":
          return String(chainId);
        case "wallet_switchEthereumChain":
        case "wallet_addEthereumChain": {
          const asked = (args[0] as { chainId?: string } | undefined)?.chainId;
          if (asked !== undefined && Number(asked) === chainId) return null;
          throw failure(4902, en("This wallet uses the network SEAL is on."));
        }
        case "wallet_requestPermissions":
        case "wallet_getPermissions":
          return [{ parentCapability: "eth_accounts" }];
        case "personal_sign": {
          const [message, from] = args as [string, string];
          own(from);
          return current().signMessage(
            isHexString(message) ? getBytes(message) : message,
          );
        }
        case "eth_signTypedData_v4": {
          const [from, json] = args as [string, string | object];
          own(from);
          const typed = typeof json === "string" ? JSON.parse(json) : json;
          const { EIP712Domain: _domain, ...types } = typed.types as Record<
            string,
            TypedDataField[]
          >;
          return current().signTypedData(typed.domain, types, typed.message);
        }
        case "eth_sendTransaction": {
          const tx = args[0] as Record<string, string | undefined>;
          own(tx.from);
          const request: TransactionRequest = {
            to: tx.to,
            data: tx.data ?? tx.input,
            value: quantity(tx.value),
            gasLimit: quantity(tx.gas ?? tx.gasLimit),
            nonce: tx.nonce === undefined ? undefined : Number(tx.nonce),
            maxFeePerGas: quantity(tx.maxFeePerGas),
            maxPriorityFeePerGas: quantity(tx.maxPriorityFeePerGas),
            gasPrice: quantity(tx.gasPrice),
            type: tx.type === undefined ? undefined : Number(tx.type),
            chainId,
          };
          const sent = await current().connect(rpc()).sendTransaction(request);
          return sent.hash;
        }
        case "eth_sign":
        case "eth_signTransaction":
          throw failure(4200, `${method} is not supported.`);
        default:
          if (method.startsWith("eth_") || method === "web3_clientVersion") {
            const provider = rpc() as Provider & {
              send?: (method: string, params: unknown[]) => Promise<unknown>;
            };
            if (!provider.send)
              throw failure(4200, `${method} is not supported.`);
            return provider.send(method, args);
          }
          throw failure(4200, `${method} is not supported.`);
      }
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    },
    removeListener(event, listener) {
      listeners.get(event)?.delete(listener);
    },
    close() {
      if (!signing) return;
      signing = undefined;
      for (const listener of listeners.get("accountsChanged") ?? [])
        listener([]);
    },
  };
}
