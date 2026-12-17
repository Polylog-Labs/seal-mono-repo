import { playPaymentSound } from "../payment-sounds";
import { en, say, t } from "../../../shared/i18n/core";
import { useEffect, useRef, useState, type Ref } from "react";
import { ArrowRight, Check, Info, ShieldCheck } from "lucide-react";
import { ASSETS } from "../assets";
import { formatOrderExpiry } from "../components/OrderExpiryField";
import { Modal } from "../components/Modal";
import type { SwapDraft } from "../components/SwapPage";
import { TokenBadge } from "../components/TokenBadge";
import { networkName } from "../network";
import { commify, decimalUnits } from "../number-format";
import { formatLimitPrice } from "../swap-amount";
import { OrdersPanel, type OrderRow } from "../components/trade/OrdersPanel";
import { formatBookNumber } from "../components/trade/order-book";
import type { Config } from "../types";
import { demoAmount, type DemoState } from "./demo";
import { demoLabel, demoSwapFees } from "./markets";
import {
  demoOrderStatus,
  placeDemoOrder,
  settleDemoOrder,
} from "./limit-orders";
import { DemoProofStatus } from "./DemoProofStatus";
import type { DemoProving } from "./use-demo-proving";

type Commit = (update: (state: DemoState) => DemoState) => void;

export function DemoLimitOrderDialog({
  draft,
  account,
  config,
  proving,
  commit,
  close,
  viewOrders,
  active = true,
}: {
  draft: SwapDraft;
  account: DemoState;
  config: Config;
  proving: DemoProving;
  commit: Commit;
  close: () => void;
  viewOrders: () => void;
  /** False while another page is open; the panel waits on the swap page. */
  active?: boolean;
}) {
  const [error, setError] = useState("");
  const [complete, setComplete] = useState(false);
  const ordersButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (complete) ordersButton.current?.focus();
  }, [complete]);
  const expiryMinutes = Number(draft.expiryMinutes);
  const limitPrice = formatLimitPrice(
    Number(draft.amount) / Number(draft.minimum),
    draft.source,
    draft.destination,
  );
  const sourceAmount = (value: bigint) =>
    `${commify(decimalUnits(value, ASSETS[draft.source].decimals).replace(/\.0$/, ""))} ${draft.source}`;
  let costs: ReturnType<typeof demoSwapFees> | undefined;
  let reviewError = "";
  try {
    demoAmount(draft.minimum ?? "", draft.destination);
    costs = demoSwapFees(
      draft.source,
      draft.destination,
      demoAmount(draft.amount, draft.source),
      config,
    );
    if (costs.debit > account.balances[draft.source])
      reviewError = en(
        "Your balance must cover the sell amount and trading fee.",
      );
  } catch (cause) {
    reviewError =
      cause instanceof Error ? cause.message : en("Check your order amounts.");
  }
  async function submit() {
    if (proving.running) return;
    setError("");
    try {
      const terms = {
        id: crypto.randomUUID(),
        source: draft.source,
        destination: draft.destination,
        ...(draft.sourceEarning !== undefined && {
          sourceEarning: draft.sourceEarning,
        }),
        ...(draft.destinationEarning !== undefined && {
          destinationEarning: draft.destinationEarning,
        }),
        amount: demoAmount(draft.amount, draft.source).toString(),
        minimum: demoAmount(draft.minimum ?? "", draft.destination).toString(),
        expiresAt: (Math.floor(Date.now() / 1000) + expiryMinutes * 60) * 1000,
      };
      placeDemoOrder(account, terms, config);
      if (
        !(await proving.run(
          { kind: "order", token: draft.source, amount: BigInt(terms.amount) },
          { method: "relayer", expiresAt: terms.expiresAt / 1000 },
        ))
      )
        return;
      commit((state) => placeDemoOrder(state, terms, config));
      setComplete(true);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : en("Could not place this order."),
      );
    }
  }
  return (
    <Modal
      active={active}
      title={
        complete
          ? t("Demo limit order placed")
          : proving.running
            ? t("Authorize limit order")
            : t("Review limit order")
      }
      subtitle={networkName(config)}
      close={close}
      compact
      stable={false}
      className="limit-order-dialog"
    >
      <div className="limit-order-pair">
        <dl className="limit-order-amounts">
          <div>
            <dt>{t("Sell")}</dt>
            <dd>
              <TokenBadge symbol={draft.source} small />
              <span>
                {commify(draft.amount)} {draft.source}
              </span>
            </dd>
          </div>
          <div>
            <dt>{t("Minimum receive")}</dt>
            <dd>
              <TokenBadge symbol={draft.destination} small />
              <span>
                {draft.minimum && commify(draft.minimum)} {draft.destination}
              </span>
            </dd>
          </div>
        </dl>
        <ArrowRight size={16} aria-hidden="true" />
      </div>
      {complete ? (
        <div className="limit-order-stage">
          <div className="limit-order-placed" role="status">
            <Check size={18} aria-hidden="true" />
            <div>
              <strong>{t("Order open")}</strong>
              <p>{t("Your balance changes only when the order fills.")}</p>
            </div>
          </div>
          <button
            className="button primary full-width"
            ref={ordersButton}
            onClick={viewOrders}
          >
            {t("View orders")}
          </button>
        </div>
      ) : proving.running ? (
        <div className="limit-order-stage">
          <DemoProofStatus proving={proving} />
        </div>
      ) : (
        <div className="limit-order-stage">
          <dl className="limit-order-terms">
            <div>
              <dt>{t("Limit price")}</dt>
              <dd>{limitPrice ?? "—"}</dd>
            </div>
            <div>
              <dt>{t("Expires in")}</dt>
              <dd>{formatOrderExpiry(draft.expiryMinutes ?? "")}</dd>
            </div>
            <div>
              <dt>{t("Fill policy")}</dt>
              <dd>{t("Full fill only")}</dd>
            </div>
            {costs && (
              <>
                <div>
                  <dt>
                    {t("Trading fee ({percent}%)", {
                      percent: costs.bps / 100,
                    })}
                  </dt>
                  <dd>{sourceAmount(costs.fee)}</dd>
                </div>
                <div className="limit-order-total">
                  <dt>{t("Total debit on fill")}</dt>
                  <dd>{sourceAmount(costs.debit)}</dd>
                </div>
              </>
            )}
          </dl>
          <div className="limit-order-route">
            <ShieldCheck size={16} aria-hidden="true" />
            <span>{t("Simulated submission")}</span>
            <strong>{t("ZK Intent Service")}</strong>
          </div>
          <p className="limit-order-note">
            <Info size={15} aria-hidden="true" />
            <span>
              {t(
                "Funds stay available until the order fills. Spending them can prevent a fill.",
              )}
            </span>
          </p>
          {(reviewError || error || proving.error) && (
            <p className="form-error" role="alert">
              {say(reviewError || error || proving.error)}
            </p>
          )}
          <div className="limit-order-actions">
            <button className="button secondary" onClick={close}>
              {t("Edit order")}
            </button>
            <button
              className="button primary"
              disabled={!!reviewError}
              onClick={() => void submit()}
            >
              {t("Generate order proof")}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
export function DemoLimitOrders({
  account,
  commit,
  disabled,
  hidden,
  panelRef,
}: {
  account: DemoState;
  commit: Commit;
  disabled: boolean;
  hidden: boolean;
  panelRef?: Ref<HTMLElement>;
}) {
  const orders = account.orders ?? [];
  const hasOrders = orders.length > 0;
  const [now, setNow] = useState(Date.now());
  const [error, setError] = useState("");
  useEffect(() => {
    if (!hasOrders) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasOrders]);
  function act(id: string, action: "fill" | "cancel") {
    setError("");
    try {
      commit((state) => settleDemoOrder(state, id, action));
      if (action === "fill") playPaymentSound();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : en("Order could not be updated."),
      );
    }
  }
  const rows = orders.map((order): OrderRow & { open: boolean } => {
    const status = demoOrderStatus(order, now);
    const sell = Number(
      decimalUnits(BigInt(order.amount), ASSETS[order.source].decimals),
    );
    const receive = Number(
      decimalUnits(BigInt(order.minimum), ASSETS[order.destination].decimals),
    );
    return {
      id: order.id,
      open: status === "open",
      time: order.createdAt,
      type: t("Limit"),
      sell: hidden ? "••••" : demoLabel(BigInt(order.amount), order.source),
      receive: hidden
        ? "••••"
        : demoLabel(BigInt(order.minimum), order.destination),
      price:
        sell > 0
          ? `${formatBookNumber(receive / sell)} ${order.destination}`
          : undefined,
      expires: order.expiresAt,
      status: {
        open: t("Open", undefined, "order"),
        filled: t("Filled"),
        cancelled: t("Cancelled"),
        expired: t("Expired"),
      }[status],
      tone: status === "open" ? "open" : status === "filled" ? "done" : "muted",
      actions: status === "open" && (
        <div className="orders-row-actions">
          <button
            type="button"
            className="orders-action"
            disabled={disabled}
            onClick={() => act(order.id, "fill")}
          >
            {t("Simulate fill")}
          </button>
          <button
            type="button"
            className="orders-action orders-cancel"
            disabled={disabled}
            onClick={() => act(order.id, "cancel")}
          >
            {t("Cancel")}
          </button>
        </div>
      ),
    };
  });
  const open = rows.filter((row) => row.open);
  return (
    <OrdersPanel
      demo
      panelRef={panelRef}
      open={open}
      history={rows.filter((row) => !row.open)}
      cancelAll={
        disabled
          ? undefined
          : () => open.forEach((row) => act(row.id, "cancel"))
      }
      error={
        error && (
          <p className="form-error" role="alert">
            {say(error)}
          </p>
        )
      }
    />
  );
}
