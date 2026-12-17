/**
 * The account root: 24 recovery words (docs/protocol/KEYS.md). Every key of the account derives
 * from them; the vault keeps their 32 bytes of entropy so an unlocked account can derive the rest.
 * The recovery file is the one thing a person must keep: a printable PDF with the words.
 */
import { en } from "../../shared/i18n/core";
import {
  Mnemonic,
  concat,
  getBytes,
  keccak256,
  toBeHex,
  toUtf8Bytes,
} from "ethers";
import { encodeSealAddress, wordKeys } from "@seal-pool/sdk/stark";
import { loadHelpers } from "./stark-prover";
import {
  createRootPhrase,
  rootKey,
  rootSeed,
  ROOT_LABELS,
  normalizeRootPhrase,
  readRecoverySheet,
  recoverySheetPdf,
} from "@seal-pool/sdk";
import type { AccountVault } from "./types";
import { datedDownloadName } from "./files";
import { accountKeyCache } from "./account-key-cache";
import { appShell } from "./platform/shell";

export interface AccountKeys {
  spendKeyHash: bigint;
  viewingSecret: Uint8Array;
  viewingPublicKey: Uint8Array;
  recoveryKey: Uint8Array;
  indexingKey: Uint8Array;
}

export async function deriveRootKeys(phrase: string) {
  const helpers = await loadHelpers();
  const spendKeyHash = BigInt(helpers.accountPk(phrase));
  const words = wordKeys(phrase);
  const seed = rootSeed(phrase);
  try {
    return {
      spendKeyHash,
      viewingSecret: words.viewingSecret,
      viewingPublicKey: words.viewing.publicKey,
      recoveryKey: words.recoveryKey,
      depositAddressKey: words.depositAddressKey,
      indexingKey: rootKey(seed, ROOT_LABELS.indexing),
      vaultKey: rootKey(seed, ROOT_LABELS.vault),
      backupSecret: rootKey(seed, ROOT_LABELS.backup),
      linkKey: words.linkKey,
      marginKey: rootKey(seed, ROOT_LABELS.margin),
      statementKey: rootKey(seed, ROOT_LABELS.statement),
    };
  } finally {
    seed.fill(0);
    words.viewing.secretKey.fill(0);
  }
}
export type RootKeys = Awaited<ReturnType<typeof deriveRootKeys>>;

export type VaultKeys = AccountKeys & {
  root?: Uint8Array;
  marginKey?: Uint8Array;
  linkKey?: Uint8Array;
  backupSecret?: Uint8Array;
  accountId?: string;
};

/**
 * The account's id on this device: the last 20 bytes of
 * `keccak256("seal.account.id|" ‖ X-Wing viewing public key)`. The viewing key is in the account's
 * payment address, so a saved profile is checked against it (account-profile.ts). Never an
 * Ethereum destination.
 */
export const accountIdOf = (viewingPublicKey: Uint8Array) =>
  `0x${keccak256(concat([toUtf8Bytes("seal.account.id|"), viewingPublicKey])).slice(-40)}`;

/**
 * The account's SEAL address from its keys: `pk` and the viewing key (SPEC §4.13), the same as
 * `PositionWallet.paymentAddress` on every network.
 */
export function accountAddress(
  keys: Pick<AccountKeys, "spendKeyHash" | "viewingPublicKey">,
) {
  return encodeSealAddress({
    pk: toBeHex(keys.spendKeyHash, 32),
    viewingKey: keys.viewingPublicKey,
  });
}

export { createRootPhrase, normalizeRootPhrase };

export const phraseFromEntropy = (entropy: Uint8Array) =>
  Mnemonic.fromEntropy(entropy).phrase;
export const entropyFromPhrase = (phrase: string) =>
  getBytes(Mnemonic.fromPhrase(normalizeRootPhrase(phrase)).entropy);

const vaultKeys = (
  root: RootKeys,
  entropy: Uint8Array,
  accountId: string,
): VaultKeys => ({
  spendKeyHash: root.spendKeyHash,
  viewingSecret: root.viewingSecret,
  viewingPublicKey: root.viewingPublicKey,
  recoveryKey: root.recoveryKey,
  indexingKey: root.indexingKey,
  root: entropy,
  marginKey: root.marginKey,
  linkKey: root.linkKey,
  backupSecret: root.backupSecret,
  accountId,
});

/** Vault keys for a phrase: the account keys plus the root entropy. */
export async function vaultKeysFromPhrase(phrase: string) {
  const root = await deriveRootKeys(phrase);
  const id = accountIdOf(root.viewingPublicKey);
  return { root, keys: vaultKeys(root, entropyFromPhrase(phrase), id) };
}

/** A vault whose root derives another spending key: never used. */
class ForeignRootError extends Error {
  constructor() {
    super(
      en(
        "This saved account’s recovery words belong to another account. Its data is left as it is.",
      ),
    );
    this.name = "ForeignRootError";
  }
}

/** Every key derived from the vault's root. Accounts without a root can't be used. */
export function rootKeysOf(
  vault: Pick<AccountVault, "keys">,
): Promise<RootKeys> {
  const entropy = (vault.keys as VaultKeys).root;
  if (!(entropy instanceof Uint8Array) || entropy.length !== 32)
    return Promise.reject(
      new Error(
        "This account has no recovery words. Create a new account to use this version of SEAL.",
      ),
    );
  const cache = accountKeyCache(vault);
  if (cache?.root) return cache.root;
  const { spendKeyHash } = vault.keys;
  const keys = deriveRootKeys(phraseFromEntropy(entropy)).then((derived) => {
    if (derived.spendKeyHash !== spendKeyHash) throw new ForeignRootError();
    return derived;
  });
  if (cache) {
    cache.root = keys;
    void keys.catch(() => {
      cache.root = undefined;
    });
  }
  return keys;
}

// ---------------------------------------------------------------------------------------------
// The recovery file.

export const recoveryFileName = (name?: string, at = Date.now()) =>
  datedDownloadName("account", name, at, "pdf");

/** A visual check for this download, never a credential. Uses only the sheet's public metadata. */
export function recoverySetupCode(accountId: string, createdAt: number) {
  const digest = keccak256(toUtf8Bytes(`seal.setup|${accountId}|${createdAt}`));
  return (BigInt(digest) % 1_000_000n).toString().padStart(6, "0");
}

/**
 * The recovery file: a printable PDF with the 24 words, instructions and warnings, which also
 * carries the words as an attached text file that SEAL reads back (the SDK's recovery sheet). No
 * script, image, link or embedded font, so opening it never makes a network request.
 */
export const recoveryFilePdf = (
  phrase: string,
  account: { id: string; name: string; backupRelayers?: readonly string[] },
  createdAt = Date.now(),
) =>
  recoverySheetPdf(phrase, {
    ...account,
    createdAt,
    setupCode: recoverySetupCode(account.id, createdAt),
  });

/** Read a recovery PDF or literal words locally. */
export const readRecoveryFile = (file: Uint8Array | string) =>
  readRecoverySheet(file);

// ---------------------------------------------------------------------------------------------
// Before the first deposit: an account with its recovery file checked.

/**
 * The recovery words are kept: checked against the saved file on the website; in the SEAL app,
 * which checks nothing, saved as the PDF or copied. Until then SEAL reminds, nothing more.
 */
export function recoveryKept(vault: AccountVault | undefined) {
  return !!(vault?.recoveryVerifiedAt || (appShell && vault?.recoverySavedAt));
}

/**
 * Why a deposit must wait, or undefined when the account is ready for funds. The app keeps the
 * account on the device itself and never holds a deposit back for the words.
 */
export function depositGate(
  vault: AccountVault | undefined,
): string | undefined {
  if (!vault?.access || appShell) return undefined;
  if (!vault.recoveryVerifiedAt)
    return en(
      "Save your recovery file and check it before your first deposit. It is the only way back into your funds.",
    );
  return undefined;
}
