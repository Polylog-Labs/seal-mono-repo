import { memoHash, type MemoStore } from "@seal-pool/sdk/stark";
import {
  actionConfirmed,
  actionDelivered,
  readActionProgress,
  updateActionProgress,
  type Delivery,
} from "./action-progress";

type DeliveryOptions = Parameters<typeof deliverMemo>[2];

/**
 * The account's sync saw the action in the pool: its steps say it is confirmed and, for a payment
 * to an address, its message is then delivered (`deliverMemo`). The delivery, when one was due.
 */
export async function confirmAction(
  store: () => Promise<MemoStore | undefined>,
  transactionHash?: string,
  options?: DeliveryOptions,
): Promise<Delivery | undefined> {
  updateActionProgress((progress) =>
    actionConfirmed(progress, transactionHash),
  );
  const sent = readActionProgress();
  if (sent?.stage !== "delivering") return undefined;
  const delivered = sent.memo
    ? await deliverMemo(await store(), sent.memo, options)
    : "missing";
  updateActionProgress((progress) => actionDelivered(progress, delivered));
  return delivered;
}

/**
 * After a payment the funding wallet sent: whether its message is still missing from the memo
 * store. One sent while the store couldn't be reached (`undelivered`, seal-wallet.ts
 * `memoUndelivered`) is uploaded now if the store is back. Otherwise the payment stays
 * undelivered, and its receipt says to send the recipient the payment file.
 */
export async function walletPaymentUndelivered(
  store: () => Promise<MemoStore | undefined>,
  memo: string | undefined,
  undelivered: (memo: string | undefined) => boolean,
) {
  if (!memo || !undelivered(memo)) return false;
  return (await deliverMemo(await store(), memo, { reads: 1 })) === "missing";
}

/** How often, and how long apart, the memo store is read for a payment's message. */
const READS = 8;
const READ_GAP_MS = 1_500;

/**
 * Makes sure the memo store holds a payment's message, so the recipient's account finds it by
 * itself. The relayer that sent the payment stores it once the transaction is mined; this reads
 * the store for it (`GET /memos/{memoHash}`) a few times, and uploads it from this device when it
 * is still missing (`PUT`, as a wallet-sent payment does before its transaction). The relayer
 * already holds this message from the submission, so neither request tells it anything new.
 */
export async function deliverMemo(
  store: MemoStore | undefined,
  memo: string,
  {
    reads = READS,
    gapMs = READ_GAP_MS,
    wait = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: {
    reads?: number;
    gapMs?: number;
    wait?: (ms: number) => Promise<void>;
  } = {},
): Promise<Delivery> {
  if (!store) return "missing";
  const hash = memoHash(memo);
  for (let read = 0; read < reads; read++) {
    if (await store.get(hash).catch(() => undefined)) return "relayer";
    if (read < reads - 1) await wait(gapMs);
  }
  try {
    await store.put(memo);
    return "uploaded";
  } catch {
    return "missing";
  }
}
