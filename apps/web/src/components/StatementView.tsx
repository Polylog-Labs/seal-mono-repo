import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import {
  statementReport,
  type Statement,
  type StatementActivity,
  type StatementCheck,
  type StatementReportAmount,
  type StatementScreeningVerification,
} from "@seal-pool/sdk/stark";
import type { PoolPosition } from "@seal-pool/sdk/stark";
import type { TokenSymbol } from "../assets";
import { copyText } from "../clipboard";
import { capAmount, type AmountRounding } from "../token-amount";
import { TokenBadge } from "./TokenBadge";
import { TransactionChip } from "./ActivityDetail";
import { tokenIcons } from "../../../shared/token-icons";
import { say, t } from "../../../shared/i18n/core";
import "./activity-detail.css";
// The earning badge's sprout.
import "./token-select.css";
import "./statements.css";

/** The checks of a verification, each marked ✓ or ✕. */
export function StatementChecks({ checks }: { checks: StatementCheck[] }) {
  return (
    <ul className="statement-checks">
      {checks.map((check, i) => (
        <li key={i} data-status={check.status}>
          <span aria-hidden="true">{check.status === "verified" ? "✓" : "✕"}</span>{" "}
          {say(check.text)}
        </li>
      ))}
    </ul>
  );
}

/** "0x04E7…C8C6": the full address stays in the title and the copy. */
const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
/** A line of text with every address in it shortened ("through deposit address 0xA0b8…eB48"). */
const shortenAddresses = (text: string) => text.replace(/0x[0-9a-fA-F]{40}\b/g, shortAddress);

/** An address, short, with its copy. */
function Address({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <span className="statement-address">
      <code title={address}>{shortAddress(address)}</code>
      <button
        type="button"
        aria-label={t("Copy address")}
        title={t("Copy address")}
        onClick={async () => {
          clearTimeout(timer.current);
          try {
            await copyText(address);
            setCopied(true);
            timer.current = setTimeout(() => setCopied(false), 2000);
          } catch {
            setCopied(false);
          }
        }}
      >
        {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      </button>
      <span role="status" className="visually-hidden">
        {copied ? t("Copied") : ""}
      </span>
    </span>
  );
}

/**
 * An amount as the app shows every amount (`capAmount`): a balance rounded down, an entry's to the
 * nearest. The exact one is in its title (the PDF prints it in full); `*` marks an earning
 * position's pool shares, explained below the table.
 */
function Amount({ value, asset, rounding }: { value: StatementReportAmount; asset?: boolean; rounding: AmountRounding }) {
  return (
    <span className="statement-amount" title={`${value.amount} ${value.asset}`}>
      {capAmount(value.amount, value.shares ? `${value.asset} shares` : value.asset, rounding)}
      {value.shares && <sup>*</sup>}
      {asset && <span className="statement-asset"> {value.asset}</span>}
    </span>
  );
}

/** One side of an entry, Out or In: each amount on its own line. */
function Side({ side, label, amounts }: { side: "out" | "in"; label: string; amounts: StatementReportAmount[] }) {
  return (
    <td className="num" data-side={side} data-label={label}>
      {amounts.length ? amounts.map((a, j) => <Amount key={j} value={a} asset rounding="nearest" />) : <span className="statement-none">–</span>}
    </td>
  );
}

/**
 * A statement as its PDF prints it: the summary, the balances, one row per entry and the screening
 * of each funding address. With `screening` (a verification), each address shows the file's answer
 * and the list's answer now side by side. A wide card shows the entries as a table; a narrow one
 * (a phone, the verifier's column) one card per entry.
 */
export function StatementView({
  statement,
  activity,
  positions,
  network,
  screening,
}: {
  statement: Statement;
  activity: StatementActivity;
  positions: readonly PoolPosition[];
  network?: string;
  screening?: StatementScreeningVerification;
}) {
  const report = statementReport(statement, activity, { positions, network });
  const chainId = Number(statement.deployment.chainId);
  const answer = (listed: boolean | undefined) =>
    listed === undefined ? t("Not screened") : listed ? t("On the screening list") : t("Not on the screening list");
  const position = (id: string) => positions.find((p) => BigInt(p.id) === BigInt(id));
  const addresses =
    screening?.addresses ??
    report.screening.addresses.map((a) => ({ address: a.address, stated: a.listed, now: undefined }));
  return (
    <div className="statement-view">
      <dl className="statement-summary">
        <dt>{t("Network")}</dt>
        <dd>{report.network}</dd>
        <dt>{t("Statement block")}</dt>
        <dd>
          <span className="statement-number">{report.block}</span> · {report.time}
        </dd>
        <dt>{t("Covers")}</dt>
        <dd>{statement.scope.kind === "all" ? t("Whole history") : report.covers}</dd>
        {report.audience && (
          <>
            <dt>{t("Made for")}</dt>
            <dd>{report.audience}</dd>
          </>
        )}
        {report.reference && (
          <>
            <dt>{t("Reference")}</dt>
            <dd>{report.reference}</dd>
          </>
        )}
      </dl>
      <section className="statement-part">
        <h4>{t("Balances")}</h4>
        {report.balances.length ? (
          <ul className="statement-balances">
            {report.balances.map((b) => {
              const p = position(b.position);
              const symbol = p && Object.hasOwn(tokenIcons, p.symbol) ? (p.symbol as TokenSymbol) : undefined;
              return (
                <li key={b.position} className="statement-balance">
                  {symbol ? (
                    <TokenBadge symbol={symbol} small earning={p?.mode === "aave"} />
                  ) : (
                    <span className="token-badge small statement-badge-unknown" aria-hidden="true" />
                  )}
                  <span className="statement-balance-name">
                    <strong>{p?.symbol ?? b.asset}</strong>
                    {p && <small>{p.mode === "aave" ? t("Earning yield") : t("Idle")}</small>}
                  </span>
                  <Amount value={b} rounding="down" />
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="statement-hint">{t("Nothing held.")}</p>
        )}
      </section>
      <section className="statement-part">
        <h4>{t("Activity")}</h4>
        {report.rows.length ? (
          <div className="statement-scroll">
            <table className="statement-activity">
              <thead>
                <tr>
                  <th scope="col">{t("Date (UTC)")}</th>
                  <th scope="col">{t("Type and counterparty")}</th>
                  <th scope="col" className="num">
                    {t("Out")}
                  </th>
                  <th scope="col" className="num">
                    {t("In")}
                  </th>
                  <th scope="col">{t("Transaction")}</th>
                </tr>
              </thead>
              <tbody>
                {report.rows.map((row, i) => (
                  <tr key={i} className="statement-entry" data-kind={row.type}>
                    <td className="statement-when">
                      <span className="statement-date">{row.date}</span>
                      <span className="statement-time">{row.time}</span>
                    </td>
                    <td className="statement-what">
                      <strong>{say(row.type)}</strong>
                      {row.party.map((p, j) =>
                        p.address ? (
                          <Address key={j} address={p.text} />
                        ) : (
                          <small key={j} className="statement-role">
                            {shortenAddresses(say(p.text))}
                          </small>
                        ),
                      )}
                      {row.note && <small className="statement-role">{shortenAddresses(say(row.note))}</small>}
                    </td>
                    <Side side="out" label={t("Out")} amounts={row.out} />
                    <Side side="in" label={t("In")} amounts={row.in} />
                    <td className="statement-tx">
                      <ul className="activity-detail-links">
                        <TransactionChip label={say(row.type)} hash={row.transaction} chainId={chainId} bare />
                      </ul>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="statement-hint">{t("No activity in this statement.")}</p>
        )}
        {report.shares && (
          <p className="statement-footnote">
            {t("Amounts marked * are pool shares of an earning position, shown in the asset’s units.")}
          </p>
        )}
      </section>
      <section className="statement-part">
        <h4>{t("Screening of funding addresses")}</h4>
        {addresses.length ? (
          <ul className="statement-screening">
            {addresses.map((a) => (
              <li key={a.address} data-listed={a.stated || a.now || undefined}>
                <Address address={a.address} />
                <span className="statement-answers">
                  <span data-listed={a.stated || undefined}>
                    {t("In the file:")} {answer(a.stated)}
                  </span>
                  {screening && (
                    <span data-listed={a.now || undefined}>
                      {t("Now:")} {screening.now ? answer(a.now) : t("no list to check against")}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="statement-hint">{t("No deposits in this statement, so no funding addresses to screen.")}</p>
        )}
      </section>
    </div>
  );
}
