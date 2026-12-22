/**
 * Checks before money leaves: the first payment to a new recipient, a withdrawal to a new
 * address, an address that looks like one already used (address poisoning), and a withdrawal to a
 * contract. Each check is a warning the person must acknowledge in the review; none blocks, but
 * for ETH (`ethPayoutCheck`): an ETH withdrawal to a SEAL deposit address bound to a token is
 * refused, and the batch route isn't offered to a contract that a batch payout's gas can't pay.
 */
import { en } from "../../shared/i18n/core";
import {
  depositAddressImplementation,
  depositAddressTermsOf,
  positionOf,
} from "@seal-pool/sdk/stark";
import { ZeroAddress, getAddress, isAddress, type Provider } from "ethers";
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
  /** The withdrawal pays ETH: a contract that refuses it can lose it (`ethPayoutCheck`). */
  eth?: boolean,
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
          message: eth
            ? // The pool holds a refused payout for its payee, and only the payee can claim it.
              en(
                "This address has contract code. If it refuses ETH from the pool, the pool keeps the ETH for it, and only this contract can claim it. Confirm it accepts ETH, or your funds could be lost.",
              )
            : en(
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

/** What an ETH withdrawal pays, and from where: what `ethPayoutCheck` needs. */
export interface EthPayout {
  /** The pool's chain. The funding wallet may be on another, whose node can't tell. */
  chainId: number;
  /** The pool, which sends the ETH. */
  pool: string;
  /** The wei it pays the recipient. */
  amount: bigint;
  /** The deployment's deposit-address factories, the current one and any it replaced. */
  depositAddressFactories: readonly string[];
}

/**
 * The gas a batch gives an ETH payee: the pool's `BATCH_PAY_GAS`. A payee that needs more refuses
 * the payout, which the pool holds for it to claim.
 */
const BATCH_ETH_PAYEE_GAS = 50_000n;
/** A transaction's own gas, before its call: an `eth_call` gives the payee what is left. */
const TRANSACTION_GAS = 21_000n;

/**
 * Whether an `eth_call` failed because the payee reverted or ran out of gas. ethers reports every
 * failed `eth_call` as a missing revert, so only the node's own error (`info.error`) tells it from
 * a node that couldn't run the call.
 */
const payeeRefused = (error: unknown) =>
  /revert|out ?of ?gas/i.test(
    JSON.stringify(
      (error as { info?: { error?: unknown } } | undefined)?.info?.error ?? "",
    ),
  );

/** An ETH withdrawal's recipient can't take ETH from the pool: no review is shown. */
export class EthPayoutRefused extends Error {}

/**
 * What an ETH withdrawal needs of its recipient. The pool pays ETH with a call, and holds a
 * refused payment in `pending` that only the payee can `claim`: a contract with no way to call
 * the pool loses it.
 * - A SEAL deposit address of this deployment bound to a token refuses ETH and can't claim (#375):
 *   throws `EthPayoutRefused`.
 * - A batch payout gives the payee only `BATCH_ETH_PAYEE_GAS` (#382): `batch` is true only for
 *   an address without code, or one whose `eth_call` from the pool with that gas went through, as
 *   the relayer checks it (`eth_payout_arrives` in intent-service-rs/src/batch/host.rs).
 * Like the contract warning, it asks only the funding wallet's provider; without one it is
 * skipped and `batch` stays true. When that wallet is on another chain, its node fails or the pool
 * holds less ETH than the payout (an Aave position's), only the direct route is offered.
 */
export async function ethPayoutCheck(
  address: string,
  payout: EthPayout,
  provider?: Pick<Provider, "getNetwork" | "getCode" | "call">,
): Promise<{ batch: boolean; warnings: RecipientWarning[] }> {
  if (!provider) return { batch: true, warnings: [] };
  const target = getAddress(address);
  const unchecked = {
    batch: false,
    warnings: [
      {
        level: "caution" as const,
        message: en(
          "Couldn’t check that this address accepts ETH from a batch, so only the direct route is offered. If it is a contract that refuses ETH, the pool keeps the ETH for it, and only that contract can claim it.",
        ),
      },
    ],
  };
  let code: string;
  try {
    if ((await provider.getNetwork()).chainId !== BigInt(payout.chainId))
      return unchecked;
    code = await provider.getCode(target);
  } catch {
    return unchecked;
  }
  if (!code || code === "0x") return { batch: true, warnings: [] };
  for (const factory of payout.depositAddressFactories) {
    const terms = depositAddressTermsOf(
      code,
      depositAddressImplementation(factory),
    );
    if (terms && positionOf(terms.position).token !== ZeroAddress)
      throw new EthPayoutRefused(
        en(
          "This is a SEAL deposit address for a token, and it can’t accept ETH: ETH withdrawn to it would stay in the pool for good. Withdraw to another address.",
        ),
      );
  }
  try {
    await provider.call({
      from: payout.pool,
      to: target,
      value: payout.amount,
      gasLimit: TRANSACTION_GAS + BATCH_ETH_PAYEE_GAS,
    });
    return { batch: true, warnings: [] };
  } catch (error) {
    if (!payeeRefused(error)) return unchecked;
    return {
      batch: false,
      warnings: [
        {
          level: "caution",
          message: en(
            "This address didn’t accept ETH with the 50,000 gas a batch gives it, so only the direct route is offered.",
          ),
        },
      ],
    };
  }
}

/** What a review shows about its recipient, and how it remembers the recipient once confirmed. */
export interface RecipientCheck {
  warnings: RecipientWarning[];
  remember: () => Promise<void>;
  /** False when a batch must not pay it (`ethPayoutCheck`). */
  batch?: boolean;
}
export async function recipientCheck(
  session: Session | null | undefined,
  kind: RecipientKind,
  address: string,
  provider?: Pick<Provider, "getNetwork" | "getCode" | "call">,
  own?: string,
  /** More warnings to show with these, such as what a withdrawal links (`exitWarnings`). */
  extra: readonly RecipientWarning[] = [],
  /** A withdrawal that pays ETH: refused, or kept off the batch route, by `ethPayoutCheck`. */
  eth?: EthPayout,
): Promise<RecipientCheck | undefined> {
  if (!session) return undefined;
  const [warnings, payout] = await Promise.all([
    recipientWarnings(session.vault, kind, address, provider, own, !!eth),
    eth && kind === "withdraw"
      ? ethPayoutCheck(address, eth, provider)
      : { batch: true, warnings: [] },
  ]);
  return {
    warnings: [...warnings, ...payout.warnings, ...extra],
    remember: () => rememberRecipient(session, kind, address),
    batch: payout.batch,
  };
}
