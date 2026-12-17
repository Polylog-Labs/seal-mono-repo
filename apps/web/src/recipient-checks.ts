/**
 * Checks before money leaves: the first payment to a new recipient, a withdrawal to a new
 * address, an address that looks like one already used (address poisoning), and a withdrawal to a
 * contract. Each check is a warning the person must acknowledge in the review; none blocks.
 */
import { en } from "../../shared/i18n/core";
import { getAddress, isAddress, type Provider } from "ethers";
import { looksLikeSealAddress } from "./files";
import { saveVault } from "./storage";
import type { AccountVault, Session } from "./types";

export type RecipientKind = "withdraw" | "payment";
export interface RecipientWarning {
  level: "caution" | "warning";
  message: string;
  /** About what the action links publicly, not about the address being the right one. */
  kind?: "privacy";
}
export interface KnownRecipient {
  kind: RecipientKind;
  address: string;
  firstUsedAt: number;
}

const normal = (kind: RecipientKind, address: string) =>
  kind === "withdraw" && isAddress(address)
    ? getAddress(address).toLowerCase()
    : address.trim();

/** Recipients this account has paid before, and saved contacts. */
export function knownRecipients(vault: AccountVault, kind: RecipientKind) {
  const known = new Set<string>();
  for (const r of vault.knownRecipients ?? [])
    if (r.kind === kind) known.add(normal(kind, r.address));
  for (const contact of vault.contacts ?? [])
    if (!contact.deletedAt) {
      const address = normal(kind, contact.address);
      if (
        kind === "payment" ? looksLikeSealAddress(address) : isAddress(address)
      )
        known.add(address);
    }
  if (kind === "payment")
    for (const activity of vault.activity)
      if (activity.recipient) known.add(activity.recipient.trim());
  return known;
}

/** The part of an address a person actually reads: its first and last characters. */
function ends(kind: RecipientKind, address: string) {
  const body = kind === "withdraw" ? address.slice(2) : address.slice(5);
  return [
    body.slice(0, 4).toLowerCase(),
    body.slice(-4).toLowerCase(),
  ] as const;
}

/** Another known address with the same first and last characters as `address`. */
export function lookalike(
  kind: RecipientKind,
  address: string,
  known: Iterable<string>,
): string | undefined {
  const target = normal(kind, address);
  const [head, tail] = ends(kind, target);
  for (const other of known) {
    if (other === target) continue;
    const [h, t] = ends(kind, other);
    if (h === head && t === tail) return other;
  }
  return undefined;
}

export async function recipientWarnings(
  vault: AccountVault,
  kind: RecipientKind,
  address: string,
  /** The funding wallet's own provider: the contract check never goes to the app's RPC, which
   * would learn the withdrawal address before it is public. Without one, it is skipped. */
  provider?: Pick<Provider, "getCode">,
  /** The funding wallet: always known for withdrawals. */
  own?: string,
): Promise<RecipientWarning[]> {
  const warnings: RecipientWarning[] = [];
  const target = normal(kind, address);
  const known = knownRecipients(vault, kind);
  if (own && kind === "withdraw") known.add(normal(kind, own));
  const similar = lookalike(kind, target, known);
  if (similar)
    warnings.push({
      level: "warning",
      message: en`This address starts and ends like one you used before (${similar.slice(0, 8)}…${similar.slice(-6)}), but it is a different address. Scammers send tiny payments from lookalike addresses so you copy theirs. Check every character with the recipient.`,
    });
  if (!known.has(target))
    warnings.push({
      level: "caution",
      message:
        kind === "withdraw"
          ? en(
              "You haven’t withdrawn to this address before. A withdrawal can’t be undone; check the whole address with its owner.",
            )
          : en(
              "This is your first payment to this address. Check the whole address with the recipient before you send.",
            ),
    });
  if (kind === "withdraw" && provider)
    try {
      const code = await provider.getCode(target);
      // EIP-7702 stores a three-byte marker and exactly one delegate address on an EOA.
      // Other code can also belong to a smart wallet. Neither proves token support.
      if (/^0xef0100[0-9a-f]{40}$/i.test(code))
        warnings.push({
          level: "caution",
          message: en(
            "This account delegates to a smart contract. Check that the recipient expects this delegation before withdrawing.",
          ),
        });
      else if (code && code !== "0x")
        warnings.push({
          level: "warning",
          message: en(
            "This address has contract code. Confirm it can receive and transfer this token, or your funds could be lost.",
          ),
        });
    } catch {
      /* The check is advisory: an unreachable node doesn't block a withdrawal. */
    }
  return warnings;
}

/** Remembers a recipient once a payment or withdrawal to it went through. */
export async function rememberRecipient(
  session: Session,
  kind: RecipientKind,
  address: string,
) {
  const target = normal(kind, address);
  const list = (session.vault.knownRecipients ??= []);
  if (list.some((r) => r.kind === kind && normal(kind, r.address) === target))
    return;
  list.push({ kind, address: target, firstUsedAt: Date.now() });
  if (list.length > 1000) list.splice(0, list.length - 1000);
  await saveVault(session);
}

/** What a review shows about its recipient, and how it remembers the recipient once confirmed. */
export interface RecipientCheck {
  warnings: RecipientWarning[];
  remember: () => Promise<void>;
}
export async function recipientCheck(
  session: Session | null | undefined,
  kind: RecipientKind,
  address: string,
  provider?: Pick<Provider, "getCode">,
  own?: string,
  /** More warnings to show with these, such as what a withdrawal links (`exitWarnings`). */
  extra: readonly RecipientWarning[] = [],
): Promise<RecipientCheck | undefined> {
  if (!session) return undefined;
  const warnings = [
    ...(await recipientWarnings(session.vault, kind, address, provider, own)),
    ...extra,
  ];
  return {
    warnings,
    remember: () => rememberRecipient(session, kind, address),
  };
}
