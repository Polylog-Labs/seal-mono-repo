import { lazy, Suspense } from "react";

type PaymentTarget = {
  chainId: number;
  pool: string;
  unlocked: boolean;
  busy: boolean;
  receive: (text: string) => Promise<boolean>;
};

const Inbox =
  import.meta.env.VITE_SHELL === "app"
    ? lazy(() => import("../platform/PaymentInbox"))
    : undefined;

/** The sandbox can announce an attachment, but cannot import a real payment. */
export function PaymentDocument({ target }: { target?: PaymentTarget }) {
  return Inbox ? (
    <Suspense fallback={null}>
      <Inbox target={target} />
    </Suspense>
  ) : null;
}

export type { PaymentTarget };
