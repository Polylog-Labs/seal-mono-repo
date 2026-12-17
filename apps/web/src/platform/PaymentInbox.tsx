import { useEffect, useRef, useState } from "react";
import { say, t } from "../../../shared/i18n/core";
import type { PaymentTarget } from "../components/PaymentDocument";
import { readPaymentFile } from "../seal-payments";
import { NOT_A_PAYMENT, OTHER_POOL } from "../seal-errors";
import { watchPaymentFiles, type OpenedPayment } from "./native";

function readAddressPayment(text: string | null) {
  if (!text) return;
  try {
    const file = readPaymentFile(text);
    if ((file.kind === "direct" || file.kind === "pending") && !file.linkSk)
      return file;
  } catch {
    // An unreadable document has the same recovery path.
  }
}

/** Wait for unlock and any active review. Only the normal wallet importer can credit a note.
 * Switching networks remounts this view and reads the unacknowledged document again. */
export default function PaymentInbox({ target }: { target?: PaymentTarget }) {
  const [opened, setOpened] = useState<OpenedPayment | null>(null);
  const inbox = useRef<ReturnType<typeof watchPaymentFiles> | undefined>(
    undefined,
  );
  const handling = useRef<number | undefined>(undefined);
  const [retry, setRetry] = useState(false);
  useEffect(() => {
    const source = watchPaymentFiles(setOpened);
    inbox.current = source;
    return source.close;
  }, []);
  const payment = opened && readAddressPayment(opened.text);
  const matches =
    payment &&
    target &&
    payment.chainId === target.chainId &&
    payment.pool.toLowerCase() === target.pool.toLowerCase();
  const ready = target && target.unlocked && !target.busy && matches;
  useEffect(() => {
    if (
      !ready ||
      !target ||
      !opened?.text ||
      retry ||
      handling.current === opened.id
    )
      return;
    const source = inbox.current;
    handling.current = opened.id;
    void target.receive(opened.text).then((imported) => {
      if (imported) void source?.received(opened.id);
      else {
        handling.current = undefined;
        setRetry(true);
      }
    });
  }, [ready, target, opened, retry]);
  if (!opened || handling.current === opened.id || (ready && !retry))
    return null;
  const message = !payment
    ? say(NOT_A_PAYMENT)
    : !target
      ? t("Exit the sandbox to open this payment.")
      : !matches
        ? say(OTHER_POOL)
        : !target.unlocked
          ? t("Open your account to import this payment.")
          : retry
            ? t("Couldn’t import the payment file.")
            : t("Finish the current action to open this payment.");
  return (
    <div className="payment-document-notice" role="status">
      <span>{message}</span>
      {ready && retry && (
        <button
          className="text-button"
          type="button"
          onClick={() => setRetry(false)}
        >
          {t("Try again")}
        </button>
      )}
      <button
        type="button"
        className="text-button"
        onClick={() => {
          handling.current = opened.id;
          void inbox.current?.received(opened.id);
          setRetry(false);
        }}
      >
        {t("Dismiss")}
      </button>
    </div>
  );
}
