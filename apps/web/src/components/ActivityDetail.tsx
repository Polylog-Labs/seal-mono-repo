import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import type { ActivityDetail, DetailRow } from "../activity-detail";
import type { TokenSymbol } from "../assets";
import { copyText } from "../clipboard";
import { transactionLink } from "../transaction-explorer";
import { capAmountText } from "../token-amount";
import { TokenBadge } from "./TokenBadge";
import { tokenIcons } from "../../../shared/token-icons";
import { currentLocale, say, t } from "../../../shared/i18n/core";
import "./activity-detail.css";

/** "Nov 26, 3:12 PM", with the year when it isn't this one. */
export const activityDate = (ms: number) =>
  new Date(ms).toLocaleString(currentLocale(), {
    month: "short",
    day: "numeric",
    year:
      new Date(ms).getFullYear() === new Date().getFullYear()
        ? undefined
        : "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
/** "Wed, Dec 10, 2026, 5:37 PM": the row already says the short date. */
const fullDate = (ms: number) =>
  new Date(ms).toLocaleString(currentLocale(), {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
const short = (hash: string) => `${hash.slice(0, 8)}…${hash.slice(-6)}`;

/** The row's token, for its logo: named by the record, else the amount's own symbol ("25 USDC"). */
const tokenOf = (row: DetailRow) => {
  const symbol = row.token ?? (row.amount && row.value.split(" ").at(-1));
  return symbol && Object.hasOwn(tokenIcons, symbol)
    ? (symbol as TokenSymbol)
    : undefined;
};

/**
 * One of this account's own actions, as its records tell it: what it was, where it stands,
 * the amounts, and its transactions. Shown under an expanded Activity row.
 *
 * Its headline is the amounts (a swap's two sides, what was sent and to whom); under it where
 * it stands, when and how; then the other facts, its transactions, and what it means.
 */
export function ActivityDetailView({
  detail,
  chainId,
  hidden = false,
  showTitle = false,
}: {
  detail: ActivityDetail;
  chainId?: number;
  /** Balances are hidden: so are the amounts here. */
  hidden?: boolean;
  showTitle?: boolean;
}) {
  const shown = (row: DetailRow) =>
    row.amount
      ? hidden
        ? "••••"
        : // Amounts recorded as text show as every amount does.
          capAmountText(row.value, row.amount)
      : say(row.value, "order");
  const lead = detail.rows.filter((row) => row.place === "lead");
  const meta = detail.rows.filter((row) => row.place === "meta");
  const facts = detail.rows.filter((row) => !row.place);
  const valueClass = (row: DetailRow) =>
    [row.amount && "is-amount", row.value === "—" && "is-unknown"]
      .filter(Boolean)
      .join(" ") || undefined;
  return (
    <div className="activity-detail">
      <div className="activity-detail-head">
        {showTitle && <h4>{say(detail.title, "noun")}</h4>}
        <p className="activity-detail-meta">
          <span
            className={`account-activity-status${detail.status.tone === "done" ? "" : " is-pending"}`}
          >
            {say(detail.status.label)}
          </span>
          {detail.time !== undefined && (
            <time dateTime={new Date(detail.time).toISOString()}>
              {fullDate(detail.time)}
            </time>
          )}
          {meta.map((row) => (
            <span key={row.label}>
              <span className="visually-hidden">
                {say(row.label, "noun")}:{" "}
              </span>
              {shown(row)}
            </span>
          ))}
        </p>
      </div>
      {lead.length > 0 && (
        <dl
          className={`activity-detail-lead${lead.length > 1 ? " is-pair" : ""}${detail.status.tone === "done" ? " is-done" : ""}`}
        >
          {lead.map((row) => {
            const token = tokenOf(row);
            return (
              <div key={row.label}>
                <dt>{say(row.label, "noun")}</dt>
                <dd className={valueClass(row)}>
                  {token && <TokenBadge symbol={token} small />}
                  <span>{shown(row)}</span>
                </dd>
              </div>
            );
          })}
        </dl>
      )}
      {facts.length > 0 && (
        <dl className="activity-detail-facts">
          {facts.map((row) => (
            <div key={row.label}>
              <dt>{say(row.label, "noun")}</dt>
              <dd className={valueClass(row)}>{shown(row)}</dd>
            </div>
          ))}
        </dl>
      )}
      {detail.transactions.length > 0 && (
        <ul className="activity-detail-links" aria-label={t("Transactions")}>
          {detail.transactions.map(({ label, hash }) => (
            <TransactionChip
              key={hash}
              label={say(label, "noun")}
              hash={hash}
              chainId={chainId}
            />
          ))}
        </ul>
      )}
      {detail.summary && (
        <p className="activity-detail-summary">{say(detail.summary)}</p>
      )}
    </div>
  );
}

/**
 * One transaction: its name and short hash, on the explorer when the network has one, and a copy.
 * `bare` shows the hash alone, where a row already says what the transaction was; the name stays
 * in the link's and the copy's labels.
 */
export function TransactionChip({
  label,
  hash,
  chainId,
  bare = false,
}: {
  label: string;
  hash: string;
  chainId?: number;
  bare?: boolean;
}) {
  const link = transactionLink(chainId, hash, label);
  const [status, setStatus] = useState<"" | "copied" | string>("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copied = status === "copied";
  return (
    <li>
      {link ? (
        <a
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={link.label}
        >
          {!bare && <span>{label}</span>}
          <code>{short(hash)}</code>
          <ExternalLink size={13} aria-hidden="true" />
        </a>
      ) : (
        <span className="activity-detail-hash">
          {!bare && <span>{label}</span>}
          <code title={hash}>{short(hash)}</code>
        </span>
      )}
      <button
        type="button"
        className="activity-detail-copy"
        aria-label={t("Copy {what} transaction hash", { what: label })}
        title={t("Copy {what} transaction hash", { what: label })}
        onClick={async () => {
          clearTimeout(timer.current);
          try {
            await copyText(hash);
            setStatus("copied");
            timer.current = setTimeout(() => setStatus(""), 2500);
          } catch (error) {
            setStatus((error as Error).message);
          }
        }}
      >
        {copied ? (
          <Check size={14} aria-hidden="true" />
        ) : (
          <Copy size={14} aria-hidden="true" />
        )}
      </button>
      <span
        role="status"
        className={
          !status || copied ? "visually-hidden" : "activity-detail-copy-error"
        }
      >
        {copied ? t("Copied") : say(status)}
      </span>
    </li>
  );
}
