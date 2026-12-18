import type { Intent } from "@seal-pool/sdk/stark";
import { en } from "../../shared/i18n/core";

/**
 * Orders a reload or a closed tab left half placed, put right when the account opens.
 *
 * An order is saved with its proof before it is sent to the order hub (`placeIntent`, then
 * `publishIntent`), and marked once the hub accepts it (`published`). One proved, still open and
 * not marked may never have reached the hub: it is sent again, which a hub that lists it already
 * answers with the same receipt. One the hub refuses, or that can't be sent now, reads "Not sent",
 * with Send and Cancel.
 *
 * A device restored from the words alone holds no record of its open orders: the hub's book is
 * read in full (reading it reveals nothing about this account) and the wallet takes back its own
 * (`adoptIntents`), with the cancel key derived from the words.
 */

/** Shown on an open order the hub hasn't accepted. */
export const ORDER_NOT_SENT = en("Not sent");
export const ORDER_NOT_SENT_TITLE = en(
  "This order was proved but the order hub never received it, so nothing can fill it. Send it now, or cancel it to free its funds.",
);

/** What `resumeOrders` reads of an order row (`wallet.intents()`). */
export interface ResumableOrder {
  id: string;
  status: string;
  published?: boolean;
  intent?: Intent;
}

/** Orders proved, still open and not yet accepted by a hub: the ones a cut-off placing left. */
export const unsentOrders = <Row extends ResumableOrder>(
  rows: readonly Row[],
): (Row & { intent: Intent })[] =>
  rows.filter(
    (row): row is Row & { intent: Intent } =>
      row.status === "open" &&
      row.intent !== undefined &&
      // Its proof was dropped as final, then a reorganisation undid the fill: nothing to send.
      row.intent.proof !== "0x" &&
      !row.published,
  );

/**
 * Whether the hub answered and refused (a 4xx, other than a timeout or a rate limit), rather than
 * not answering: only then is an order known not to be on its book. An order saved before
 * records were marked may well be listed, so one the hub can't be asked about says nothing.
 */
export function hubRefused(error: unknown): boolean {
  for (let at = error, depth = 0; at && depth < 4; depth++) {
    const status = (at as { status?: unknown }).status;
    if (typeof status === "number")
      return status >= 400 && status < 500 && status !== 408 && status !== 429;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Sends each unsent order of `rows` again: `listed` (the hub's ids, lowercase, when just read)
 * marks one the hub lists already without sending it. `skip` holds ids settled this session (sent,
 * or refused). Returns the ids sent or found listed, why each refused one was, and the ids the hub
 * couldn't be asked about (tried again at the next sync).
 */
export async function resumeOrders<Row extends ResumableOrder>({
  rows,
  listed,
  skip,
  publish,
  published,
}: {
  rows: readonly Row[];
  listed?: ReadonlySet<string>;
  skip?: ReadonlySet<string>;
  publish: (intent: Intent) => Promise<unknown>;
  published: (id: string) => Promise<unknown>;
}): Promise<{
  sent: string[];
  refused: Map<string, unknown>;
  unreachable: string[];
}> {
  const sent: string[] = [];
  const refused = new Map<string, unknown>();
  const unreachable: string[] = [];
  for (const row of unsentOrders(rows)) {
    if (skip?.has(row.id.toLowerCase())) continue;
    try {
      if (!listed?.has(row.id.toLowerCase())) await publish(row.intent);
      await published(row.id);
      sent.push(row.id);
    } catch (failure) {
      if (hubRefused(failure)) refused.set(row.id, failure);
      else unreachable.push(row.id);
    }
  }
  return { sent, refused, unreachable };
}
