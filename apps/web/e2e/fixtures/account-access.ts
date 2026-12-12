import {
  readAccountStorage,
  writeAccountStorage,
} from "../../src/account-storage";
import { accountStorageKey } from "../../src/device-unlock";
import {
  finishNewAccount,
  openPrivateAccount,
  prepareNewAccount,
  readAccessRecord,
} from "../../src/private-account";
import { rememberUnlock } from "../../src/account-session";
import { decryptVault, saveVault } from "../../src/storage";
import type { Config, Session } from "../../src/types";
import { toBeHex } from "ethers";
import { fixtureNotes } from "./native-notes";

/** Cheapest parameters the file format accepts; fixtures don't need real cost. */
const TEST_COST = { memoryKiB: 19_456, passes: 1 };
export const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

/**
 * A private account created through the real setup code, skipping only the
 * UI. It is saved locked: the next page asks for `password`. `enroll(true)`
 * also unlocks it as the app does, which a reload keeps until the auto-lock delay. A weak
 * `password` stands for one chosen before the strength check, which the setup UI now refuses.
 */
export async function accountAccessFixture(
  config: Config,
  password = FIXTURE_PASSWORD,
) {
  const pending = await prepareNewAccount(config, password, {
    name: "Test account",
    cost: TEST_COST,
  });
  const address = pending.id;
  const vaultKey = pending.vaultKey;
  const rawKey = pending.rawKey.slice();
  let session: Session | undefined;
  const storageKey = accountStorageKey(config, address);
  return {
    enroll: async (remember = false) => {
      session = await finishNewAccount(pending);
      session.vault.paymentPayloads = { test: "saved recovery record" };
      await saveVault(session);
      if (remember) await rememberUnlock(address, rawKey);
      return session.vault.keys.spendKeyHash.toString();
    },
    /**
     * Save a deposit and its opening. By default fill the account file to the 10,000-note
     * limit, about 3 MB encrypted.
     */
    saveDepositDraft: async (count = 10_000) => {
      const position = config.sealPool!.positions.find(
        (p) => p.symbol === "USDC" && p.mode === "idle",
      )!.id;
      const state = await fixtureNotes(config, session!, [
        { position: toBeHex(position, 32), shares: "25000000" },
      ]);
      const [deposit] = state.notes;
      for (let i = 1; i < count; i++)
        state.notes.push({ ...deposit, cm: toBeHex(i, 32) });
      await saveVault(session!);
      return (await readAccountStorage(session!.storageKey))!.length;
    },
    close: () => {
      session?.releaseLock?.();
      session = undefined;
    },
    open: async () => {
      session = await openPrivateAccount(
        config,
        (await readAccessRecord(address))!,
        vaultKey,
      );
      return {
        identity: session.vault.keys.spendKeyHash.toString(),
        payloads: session.vault.paymentPayloads,
        signer: Boolean(session.signer),
      };
    },
    otherDeployment: async () => {
      const other = await openPrivateAccount(
        { ...config, deploymentId: config.deploymentId + "-other" },
        (await readAccessRecord(address))!,
        vaultKey,
      );
      try {
        return {
          identity: other.vault.keys.spendKeyHash.toString(),
          notes: other.vault.sealWallet?.notes.length ?? 0,
          payloads: other.vault.paymentPayloads,
          storageKey: other.storageKey,
        };
      } finally {
        other.releaseLock?.();
      }
    },
    session: () => session,
    /** The 24 recovery words: a text file of them restores the account. */
    phrase: pending.phrase,
    vaultKey,
    storageKey,
    corrupt: () => writeAccountStorage(storageKey, "corrupt ciphertext"),
    decrypt: async () =>
      decryptVault((await readAccountStorage(storageKey))!, vaultKey),
  };
}
