/**
 * The SEAL app's own Ethereum wallets, open. The app has no browser extensions, so "Connect wallet"
 * there connects one of the account's wallets (ethereum-wallets.ts: made by SEAL, or imported). It
 * pays gas and funds deposits like any connected wallet: it is an EIP-1193 provider
 * (`appWalletProvider`), so `wallet.ts` connects it as it connects an extension.
 *
 * The keys are in memory only while the account is unlocked; locking closes every provider. The
 * wallet shows exactly what it will sign, including the destination and gas limit, after the
 * page's action review. Locking or switching accounts cancels an outstanding request.
 */
import {
  HDNodeWallet,
  Wallet,
  getAddress,
  getBytes,
  hexlify,
  toUtf8Bytes,
  isHexString,
  type Provider,
  type TransactionRequest,
  type TypedDataField,
} from "ethers";
import type { InjectedProvider, InjectedWallet } from "./injected-wallets";
import {
  importedKey,
  importedPhrase,
  keptWallets,
  signingKey,
  walletName,
  withWallet,
  type EthereumWalletRecord,
} from "./ethereum-wallets";
import { saveVault } from "./storage";
import type { Session, TokenConfig } from "./types";
import { en } from "../../shared/i18n/core";

type Signing = Wallet | HDNodeWallet;
export type AppWallet = {
  address: string;
  record: EthereumWalletRecord;
  /** For `connectInjected` and the connection pill. */
  injected: InjectedWallet & { provider: AppWalletProvider };
};

const ID = "app:";
export const isAppWallet = (providerId?: string) =>
  !!providerId?.startsWith(ID);
export const appWalletId = (address: string) => `${ID}${address.toLowerCase()}`;

/** A kept wallet of the account, open; one whose keys don't match its address is refused. */
export function openWallet(
  record: EthereumWalletRecord,
  records: EthereumWalletRecord[],
  chainId: number,
  rpc: () => Provider,
  tokens: readonly TokenConfig[] = [],
): AppWallet {
  const signing = signingKey(record);
  return {
    address: getAddress(record.address),
    record,
    injected: {
      id: appWalletId(record.address),
      name: walletName(record, records),
      provider: appWalletProvider(
        signing,
        chainId,
        rpc,
        async (review, signal) => {
          const { confirmWalletAction } = await import(
            "./components/WalletApproval"
          );
          return confirmWalletAction(review, signal, tokens);
        },
      ),
    },
  };
}

/** Every wallet the account keeps, open; one that can't be opened is left out, not removed. */
export function openWallets(
  records: EthereumWalletRecord[] | undefined,
  chainId: number,
  rpc: () => Provider,
): AppWallet[] {
  const open: AppWallet[] = [];
  for (const record of keptWallets(records))
    try {
      open.push(openWallet(record, records ?? [], chainId, rpc));
    } catch {
      /* Kept as it is: the account still holds its record. */
    }
  return open;
}

/** Saves `records` as the account's wallets; on a failed save the vault keeps what it had. */
export async function saveWallets(
  session: Session,
  records: EthereumWalletRecord[],
) {
  const previous = session.vault.ethereumWallets;
  session.vault.ethereumWallets = records;
  try {
    await saveVault(session);
  } catch (error) {
    if (session.vault.ethereumWallets === records)
      session.vault.ethereumWallets = previous;
    throw error;
  }
}

/**
 * Wallets an early test build of the app kept in local storage (`seal:app-wallets:v1:`), moved
 * into the account and removed from there. Only builds of the draft app made them: drop this
 * before the first release.
 */
export async function adoptEarlyWallets(
  session: Session,
  words: () => Promise<string>,
) {
  const storageKey = `seal:app-wallets:v1:${session.address.toLowerCase()}`;
  const saved = localStorage.getItem(storageKey);
  if (!saved) return;
  const early = JSON.parse(saved) as {
    address: string;
    kind: string;
    index?: number;
    sealed?: { iv: string; data: string };
  }[];
  const bytes = (value: string) =>
    Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  let records = session.vault.ethereumWallets ?? [];
  for (const wallet of Array.isArray(early) ? early : [])
    try {
      let secret: string;
      if (wallet.sealed) {
        const plain = await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: bytes(wallet.sealed.iv),
            additionalData: new TextEncoder().encode(
              `seal-app-wallet:v1:${session.address.toLowerCase()}:${wallet.address.toLowerCase()}`,
            ),
          },
          session.encryptionKey,
          bytes(wallet.sealed.data),
        );
        secret = new TextDecoder().decode(plain);
      }
      // Made from the recovery words at m/44'/60'/0'/0/n: its key moves, never the words.
      else
        secret = HDNodeWallet.fromPhrase(
          await words(),
          undefined,
          `m/44'/60'/0'/0/${wallet.index ?? 0}`,
        ).privateKey;
      const record =
        wallet.kind === "phrase"
          ? importedPhrase(secret, wallet.index ?? 0)
          : importedKey(secret);
      if (record.address.toLowerCase() === wallet.address.toLowerCase())
        records = withWallet(records, record);
    } catch {
      /* Left where it is: nothing is removed that wasn't moved. */
      return;
    }
  await saveWallets(session, records);
  localStorage.removeItem(storageKey);
}

// ---------------------------------------------------------------------------------------------
// The provider.

export type WalletReview = {
  address: string;
  chainId: number;
} & (
  | {
      kind: "transaction";
      to: string;
      value: bigint;
      data: string;
      maxGasCost: bigint;
      nonce: number;
    }
  | { kind: "message"; data: string }
  | { kind: "typed"; data: string }
);

export type WalletApproval = (
  review: WalletReview,
  signal: AbortSignal,
) => Promise<boolean>;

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
  approve: WalletApproval,
): AppWalletProvider {
  let signing: Signing | undefined = key;
  const address = key.address;
  const lifetime = new AbortController();
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const own = (from: unknown) => {
    if (
      typeof from !== "string" ||
      from.toLowerCase() !== address.toLowerCase()
    )
      throw failure(4100, "This wallet signs only for its own address.");
  };
  const current = () => {
    if (!signing)
      throw failure(4100, en("Unlock your account to use its wallet."));
    return signing;
  };
  const network = (id: unknown) => {
    if (id !== undefined && Number(id) !== chainId)
      throw failure(4902, en("This wallet uses the network SEAL is on."));
  };
  const confirm = async (review: WalletReview) => {
    current();
    if (!(await approve(review, lifetime.signal)))
      throw failure(4001, en("Signature request rejected"));
    current();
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
          const bytes = isHexString(message)
            ? getBytes(message)
            : toUtf8Bytes(message);
          await confirm({
            kind: "message",
            address,
            chainId,
            data: hexlify(bytes),
          });
          return current().signMessage(bytes);
        }
        case "eth_signTypedData_v4": {
          const [from, json] = args as [string, string | object];
          own(from);
          // Snapshot the data before a person starts reading it.
          const typed =
            typeof json === "string" ? JSON.parse(json) : structuredClone(json);
          network(typed.domain?.chainId);
          const { EIP712Domain: _domain, ...types } = typed.types as Record<
            string,
            TypedDataField[]
          >;
          await confirm({
            kind: "typed",
            address,
            chainId,
            data: JSON.stringify(
              typed,
              (_, v) => (typeof v === "bigint" ? v.toString() : v),
              2,
            ),
          });
          return current().signTypedData(typed.domain, types, typed.message);
        }
        case "eth_sendTransaction": {
          const tx = args[0] as Record<string, string | undefined>;
          own(tx.from);
          network(tx.chainId);
          current();
          if (!tx.to) throw failure(4200, "A wallet destination is required.");
          const request: TransactionRequest = {
            to: getAddress(tx.to),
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
          const provider = rpc();
          const populated = await current()
            .connect(provider)
            .populateTransaction(request);
          network(populated.chainId);
          const perGas = populated.maxFeePerGas ?? populated.gasPrice;
          if (
            perGas == null ||
            populated.gasLimit == null ||
            populated.nonce == null
          )
            throw failure(4200, "The transaction fee could not be determined.");
          await confirm({
            kind: "transaction",
            address,
            chainId,
            to: getAddress(String(populated.to)),
            data: populated.data ?? "0x",
            value: BigInt(populated.value ?? 0),
            maxGasCost: BigInt(populated.gasLimit) * BigInt(perGas),
            nonce: populated.nonce,
          });
          // No second fee estimate between approval and signing. A lock while
          // signing must also keep the transaction from being broadcast.
          const signed = await current().signTransaction(populated);
          current();
          const sent = await provider.broadcastTransaction(signed);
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
      lifetime.abort();
      for (const listener of listeners.get("accountsChanged") ?? [])
        listener([]);
    },
  };
}
