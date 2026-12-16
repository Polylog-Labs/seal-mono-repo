import { useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { currentLocale, en, say, t } from "../../../../shared/i18n/core";
import "./orders-panel.css";

/** Which balance a side came from or went to, in words: "from Aave", with what it means. */
export interface BalanceNote {
  label: string;
  title: string;
}
export interface OrderRow {
  id: string;
  time: number;
  type: string;
  sell: string;
  sellNote?: BalanceNote;
  /** Why the amount reads "—", when it does. */
  sellTitle?: string;
  receive: string;
  receiveNote?: BalanceNote;
  price?: string;
  expires?: number;
  status: string;
  tone?: "open" | "done" | "muted" | "warn";
  actions?: ReactNode;
}

type SortKey = "time" | "expires";

/** " · from Aave", muted, its meaning on hover and for screen readers. */
const balanceNote = (note?: BalanceNote) =>
  note && (
    <span className="order-balance" title={say(note.title)}>
      {" · "}
      {say(note.label)}
      <span className="visually-hidden">: {say(note.title)}</span>
    </span>
  );

/** Tabbed account table under the ticket: open orders and their history. */
export function OrdersPanel({
  open,
  history,
  label = en("Your limit orders"),
  demo = false,
  toolbar,
  cancelAll,
  slots,
  error,
  panelRef,
  loading = false,
}: {
  open: readonly OrderRow[];
  history: readonly OrderRow[];
  label?: string;
  demo?: boolean;
  toolbar?: ReactNode;
  cancelAll?: () => void;
  slots?: { used: number; total: number };
  error?: ReactNode;
  panelRef?: Ref<HTMLElement>;
  /** The orders' state is still being read: no count, and no "No open orders" yet. */
  loading?: boolean;
}) {
  const [tab, setTab] = useState<"open" | "history">("open");
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({
    key: "time",
    descending: true,
  });
  const visibleOrders = Math.min(5, Math.max(open.length, history.length));
  const rows = [...(tab === "open" ? open : history)].sort((a, b) => {
    const delta = (a[sort.key] ?? 0) - (b[sort.key] ?? 0);
    return sort.descending ? -delta : delta;
  });
  const sortable = (key: SortKey, label: string) => (
    <th
      aria-sort={
        sort.key === key
          ? sort.descending
            ? "descending"
            : "ascending"
          : undefined
      }
    >
      <button
        type="button"
        className="orders-sort"
        onClick={() =>
          setSort({
            key,
            descending: sort.key === key ? !sort.descending : true,
          })
        }
      >
        {label}
        {sort.key === key && (
          <span aria-hidden="true">{sort.descending ? " ↓" : " ↑"}</span>
        )}
      </button>
    </th>
  );
  const time = (value?: number) =>
    value
      ? new Date(value).toLocaleString(currentLocale(), {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : "—";
  return (
    <section
      className="orders-panel"
      style={{ "--visible-orders": visibleOrders } as CSSProperties}
      data-has-orders={visibleOrders > 0 || undefined}
      aria-label={say(label)}
      ref={panelRef}
      tabIndex={panelRef ? -1 : undefined}
      aria-busy={loading || undefined}
    >
      <div className="orders-tabs">
        <div role="tablist" aria-label={t("Orders")}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "open"}
            onClick={() => setTab("open")}
          >
            {open.length && !loading
              ? t("Open orders ({count})", { count: open.length })
              : t("Open orders")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "history"}
            onClick={() => setTab("history")}
          >
            {t("Order history")}
          </button>
        </div>
        <div className="orders-tools">
          {slots && !loading && (
            <span
              className="orders-slots"
              title={t(
                "Each open order uses one of your account's order slots.",
              )}
            >
              {t("{used} of {total} order slots used", {
                used: slots.used,
                total: slots.total,
              })}
            </span>
          )}
          {demo && <small className="example-tag">{t("Demo")}</small>}
          {toolbar}
        </div>
      </div>
      {error}
      {loading ? (
        <div className="orders-loading" role="status">
          <span className="visually-hidden">{t("Reading your orders")}</span>
          <span className="balance-skeleton" />
          <span className="balance-skeleton" />
        </div>
      ) : rows.length ? (
        <div className="orders-table" key={tab} tabIndex={0}>
          <table>
            <thead>
              <tr>
                {sortable("time", t("Time"))}
                <th>{t("Type")}</th>
                <th>{t("Sell", undefined, "noun")}</th>
                <th>{t("Receive", undefined, "order")}</th>
                <th>{t("Limit price")}</th>
                {sortable("expires", t("Expires"))}
                <th>{t("Status")}</th>
                <th className="orders-actions">
                  {tab === "open" && cancelAll && open.length > 1 && (
                    <button
                      type="button"
                      className="orders-cancel-all"
                      onClick={cancelAll}
                    >
                      {t("Cancel all")}
                    </button>
                  )}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td>{time(row.time)}</td>
                  <td>{say(row.type, "order")}</td>
                  <td
                    className="num"
                    title={row.sellTitle && say(row.sellTitle)}
                  >
                    {row.sell}
                    {balanceNote(row.sellNote)}
                  </td>
                  <td className="num">
                    {row.receive}
                    {balanceNote(row.receiveNote)}
                  </td>
                  <td className="num">{row.price ?? "—"}</td>
                  <td>{time(row.expires)}</td>
                  <td>
                    <span
                      className={`order-status order-${row.tone ?? "muted"}`}
                    >
                      {say(row.status)}
                    </span>
                  </td>
                  <td className="orders-actions">{row.actions}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="orders-empty">
          <strong>
            {tab === "open" ? t("No open orders") : t("No past orders yet")}
          </strong>
          <span>
            {tab === "open"
              ? t(
                  "Limit orders you place appear here until they fill, expire or are cancelled.",
                )
              : t("Filled, cancelled and expired orders appear here.")}
          </span>
        </div>
      )}
    </section>
  );
}
