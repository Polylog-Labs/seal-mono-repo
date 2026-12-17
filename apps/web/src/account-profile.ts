import { parsePaymentAddress } from "./files";
import { accountAddress, accountIdOf } from "./account-root";
import { avatarSeed } from "./avatar-seed";
import { readAccountStorage, writeAccountStorage } from "./account-storage";
import { listAccountRecords } from "./private-account";
import { accountLabels } from "./account-names";
import { assertUnlocked } from "./storage";
import type { Session } from "./types";

const PROFILE = "seal:account-profile:";
export const profileKey = (id: string) => `${PROFILE}${id}`;

/**
 * What this device shows for a saved account while it is locked: its main SEAL
 * address (the one Receive shows) and the identicon drawn from it. It sits
 * beside the access record, not inside it: the access record is the one way
 * into the account, and stays untouched by anything but its password and name.
 * An address is meant to be shared, so nothing here is secret; nothing here
 * leaves the device either.
 */
export interface AccountProfile {
  format: "seal-account-profile";
  version: 1;
  id: string;
  /** The account's main SEAL address. */
  address: string;
  /** The identicon's seed: the address's public keys, one way from the account's secrets. */
  avatar: string;
}

function validProfile(value: unknown, id: string): AccountProfile | null {
  const profile = value as AccountProfile;
  if (
    !profile ||
    profile.format !== "seal-account-profile" ||
    profile.version !== 1 ||
    profile.id !== id ||
    typeof profile.address !== "string" ||
    profile.avatar !== avatarSeed(profile.address)
  )
    return null;
  try {
    // The address must carry this account's own viewing key, which its id derives from, so an
    // edited profile can't send a payment between your accounts to someone else.
    if (
      accountIdOf(parsePaymentAddress(profile.address).viewingPublicKey) !== id
    )
      return null;
  } catch {
    return null;
  }
  return {
    format: profile.format,
    version: profile.version,
    id,
    address: profile.address,
    avatar: profile.avatar,
  };
}

/** The saved profile, or null when there is none yet or it doesn't belong to the account. */
export async function readAccountProfile(id: string) {
  try {
    const stored = await readAccountStorage(profileKey(id));
    return stored ? validProfile(JSON.parse(stored), id) : null;
  } catch {
    return null;
  }
}

/**
 * Saves the open account's profile, derived from its own keys. Runs whenever an account is created,
 * unlocked or restored here. True when the saved profile changed.
 */
export async function saveAccountProfile(session: Session): Promise<boolean> {
  if (session.vault.access?.kind !== "private" || session.locked) return false;
  const id = session.address;
  const address = accountAddress(session.vault.keys);
  if ((await readAccountProfile(id))?.address === address) return false;
  const profile: AccountProfile = {
    format: "seal-account-profile",
    version: 1,
    id,
    address,
    avatar: avatarSeed(address),
  };
  await writeAccountStorage(profileKey(id), JSON.stringify(profile), () =>
    assertUnlocked(session),
  );
  return true;
}

/** An account saved on this device, as the switcher and the unlock screen show it. */
export interface SavedAccount {
  passkeyOnly?: true;
  hasPin?: true;
  id: string;
  /** As saved, and as its account file carries it. */
  name: string;
  /** As shown: its name, or "Account N" for a generic one. */
  label: string;
  createdAt: number;
  /** Its main SEAL address, once it has been open on this device. */
  address?: string;
  /** Its identicon's seed, with the address. */
  avatar?: string;
}

/** Every account this device can unlock, oldest first, with what shows while it is locked. */
export async function listSavedAccounts(): Promise<SavedAccount[]> {
  const records = await listAccountRecords();
  const labels = accountLabels(records);
  const profiles = await Promise.all(
    records.map((record) => readAccountProfile(record.id)),
  );
  return records
    .map((record, index) => {
      const profile = profiles[index];
      return {
        ...record,
        label: labels.get(record.id) ?? record.name,
        ...(profile
          ? { address: profile.address, avatar: profile.avatar }
          : {}),
      };
    })
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}
