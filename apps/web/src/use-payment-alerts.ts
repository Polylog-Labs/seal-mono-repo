import { useCallback, useEffect, useState } from "react";
import { usePhonePage } from "../../shared/use-phone-layout";
import type { ArrivedPayment } from "./payment-arrivals";
import { playArrivalSound } from "./payment-sounds";

/** How long the notice on the page stays. The bell keeps the payments until they're seen. */
export const PAYMENT_NOTICE_MS = 8_000;

/** `list` with the payments of `more` it doesn't hold yet. */
export function withPayments(
  list: readonly ArrivedPayment[],
  more: readonly ArrivedPayment[],
) {
  const known = new Set(list.map((payment) => payment.commitment));
  return [...list, ...more.filter((payment) => !known.has(payment.commitment))];
}

/**
 * What the owner hears and sees when payments arrive by themselves (use-account-owners.ts finds
 * them, once each): one chime for the burst, a brief notice on the page, and an entry in the
 * header's bell until it is viewed or dismissed. Payments found while a notice still shows join
 * it ("3 payments received"). Local to this tab and this account.
 */
export function usePaymentAlerts(
  account: string | undefined,
  overview = false,
) {
  const stayVisible = usePhonePage() && overview;
  const [unread, setUnread] = useState<ArrivedPayment[]>([]);
  const [notice, setNotice] = useState<{
    payments: ArrivedPayment[];
    at: number;
  }>();
  useEffect(() => {
    setUnread([]);
    setNotice(undefined);
  }, [account]);
  useEffect(() => {
    if (!notice || stayVisible) return;
    const timer = setTimeout(
      () => setNotice(undefined),
      Math.max(0, notice.at + PAYMENT_NOTICE_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [notice, stayVisible]);
  const announce = useCallback((payments: ArrivedPayment[]) => {
    if (!payments.length) return;
    playArrivalSound();
    setUnread((list) => withPayments(list, payments));
    setNotice((current) => ({
      payments: current ? withPayments(current.payments, payments) : payments,
      at: Date.now(),
    }));
  }, []);
  const dismissNotice = useCallback(() => setNotice(undefined), []);
  const clear = useCallback(() => {
    setUnread([]);
    setNotice(undefined);
  }, []);
  return {
    /** For the bell. */
    unread,
    /** For the notice on the page, while it shows. */
    notice: notice?.payments,
    announce,
    dismissNotice,
    clear,
  };
}
