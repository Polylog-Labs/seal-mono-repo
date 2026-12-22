import { en } from "../../shared/i18n/core";
import * as utils from "ethers";
import {
  LEGACY_ADDRESS_PROBLEM,
  isLegacyPaymentAddress,
  looksLikeSealAddress,
  parsePaymentAddress,
  paymentAddress,
} from "./files";
import type { Activity } from "./types";

export interface Contact {
  id: string;
  chainId: number;
  address: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}
const MAX_CONTACTS = 1000;
export function canonicalContactAddress(address: string, chainId: number) {
  if (!Number.isSafeInteger(chainId) || chainId <= 0)
    throw new Error("Invalid contact network.");
  return paymentAddress(parsePaymentAddress(address.trim()));
}
/**
 * A saved contact's or history entry's address: a SEAL address in its canonical text, or an
 * earlier version's address kept exactly as it was saved (`isLegacyPaymentAddress`), which shows
 * as needing the person's new SEAL address and is never paid.
 */
export function storedContactAddress(address: string, chainId: number) {
  if (!Number.isSafeInteger(chainId) || chainId <= 0)
    throw new Error("Invalid contact network.");
  return isLegacyPaymentAddress(address)
    ? address
    : canonicalContactAddress(address, chainId);
}
/** The send card's message for anything that isn't a SEAL address. */
export const SEAL_ADDRESS_PROBLEM = en(
  "Paste a SEAL address. It starts with SEAL_. A wallet address cannot receive a private transfer.",
);
/** Why `address` can't be paid or saved as a contact, or nothing when it can. */
export function contactAddressProblem(address: string, chainId: number) {
  if (isLegacyPaymentAddress(address.trim())) return LEGACY_ADDRESS_PROBLEM;
  try {
    canonicalContactAddress(address, chainId);
    return undefined;
  } catch (error) {
    // A SEAL address that fails a check says which: a typo, a cut, damage.
    return looksLikeSealAddress(address)
      ? (error as Error).message
      : SEAL_ADDRESS_PROBLEM;
  }
}
export function contactId(address: string, chainId: number) {
  return utils.id(`${chainId}:${storedContactAddress(address, chainId)}`);
}

/** Successful address-bound sends already live in the encrypted account history. */
export function recentRecipients(
  activity: readonly Activity[],
  chainId: number,
) {
  const recent = activity
    .filter((item) => item.kind === "send" && item.recipient)
    .sort((a, b) => b.timestamp - a.timestamp);
  return [
    ...new Set(
      recent.map((item) => storedContactAddress(item.recipient!, chainId)),
    ),
  ];
}
export function validateContacts(value: unknown): Contact[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CONTACTS)
    throw new Error("Invalid contact list in account backup.");
  const ids = new Set<string>();
  return value.map((contact: Contact) => {
    if (
      !contact ||
      typeof contact.address !== "string" ||
      typeof contact.name !== "string" ||
      !contact.name.trim() ||
      contact.name.length > 80 ||
      /[\u0000-\u001f\u007f]/.test(contact.name) ||
      !Number.isSafeInteger(contact.createdAt) ||
      contact.createdAt < 0 ||
      !Number.isSafeInteger(contact.updatedAt) ||
      contact.updatedAt < contact.createdAt ||
      (contact.deletedAt !== undefined &&
        contact.deletedAt !== contact.updatedAt) ||
      contact.address !==
        storedContactAddress(contact.address, contact.chainId) ||
      contact.id !== contactId(contact.address, contact.chainId) ||
      ids.has(contact.id)
    )
      throw new Error("Invalid contact in account backup.");
    ids.add(contact.id);
    return {
      id: contact.id,
      chainId: contact.chainId,
      address: contact.address,
      name: contact.name,
      createdAt: contact.createdAt,
      updatedAt: contact.updatedAt,
      ...(contact.deletedAt !== undefined
        ? { deletedAt: contact.deletedAt }
        : {}),
    };
  });
}
export function mergeContacts(
  first: Contact[] = [],
  second: Contact[] = [],
): Contact[] {
  const contacts = new Map<string, Contact>();
  for (const contact of [
    ...validateContacts(first),
    ...validateContacts(second),
  ]) {
    const existing = contacts.get(contact.id);
    // Equal revisions resolve deterministically; deletions win ties.
    if (
      !existing ||
      contact.updatedAt > existing.updatedAt ||
      (contact.updatedAt === existing.updatedAt &&
        ((contact.deletedAt !== undefined &&
          existing.deletedAt === undefined) ||
          ((contact.deletedAt !== undefined) ===
            (existing.deletedAt !== undefined) &&
            contact.name > existing.name)))
    )
      contacts.set(contact.id, {
        ...contact,
        createdAt: Math.min(
          contact.createdAt,
          existing?.createdAt ?? contact.createdAt,
        ),
      });
    else if (contact.createdAt < existing.createdAt)
      contacts.set(contact.id, { ...existing, createdAt: contact.createdAt });
  }
  return [...withinLimit([...contacts.values()])].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
}

/**
 * At most MAX_CONTACTS, so any two address books merge: the oldest removals go first, then, past
 * 1,000 kept contacts, the ones changed longest ago. The order is fixed, so the result doesn't
 * depend on the order of the copies. A removal that goes may let an older copy bring its contact
 * back.
 */
function withinLimit(contacts: Contact[]) {
  if (contacts.length <= MAX_CONTACTS) return contacts;
  const removed = (c: Contact) => c.deletedAt !== undefined;
  const ranked = [...contacts].sort(
    (a, b) =>
      Number(removed(a)) - Number(removed(b)) ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  );
  return ranked.slice(0, MAX_CONTACTS);
}
export function upsertContact(
  contacts: Contact[] = [],
  address: string,
  chainId: number,
  name: string,
  now = Date.now(),
) {
  address = canonicalContactAddress(address, chainId);
  const id = contactId(address, chainId);
  const previous = contacts.find((contact) => contact.id === id);
  if (
    (!previous || previous.deletedAt !== undefined) &&
    contacts.filter((contact) => contact.deletedAt === undefined).length >=
      MAX_CONTACTS
  )
    throw new Error(en("The address book holds 1,000 contacts."));
  const updatedAt = Math.max(now, (previous?.updatedAt ?? -1) + 1);
  const contact = {
    id,
    address,
    chainId,
    name: name.trim(),
    createdAt: previous?.createdAt ?? updatedAt,
    updatedAt,
  };
  validateContacts([contact]);
  return mergeContacts(contacts, [contact]);
}
export function removeContact(
  contacts: Contact[],
  id: string,
  now = Date.now(),
) {
  const contact = contacts.find((item) => item.id === id);
  if (!contact) return contacts;
  const updatedAt = Math.max(now, contact.updatedAt + 1);
  return mergeContacts(contacts, [
    { ...contact, updatedAt, deletedAt: updatedAt },
  ]);
}
