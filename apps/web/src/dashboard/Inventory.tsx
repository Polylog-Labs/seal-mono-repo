import { useEffect, useState } from "react";
import { ArrowUpRight, Coins, FileUp, LockKeyhole, Sprout } from "lucide-react";
import type { PoolPosition } from "@seal-pool/sdk/stark";
import { t } from "../../../shared/i18n/core";
import { shortAddress } from "../components/AddressAvatar";
import { formatUtcDateTime } from "../date-time";
import { transactionLink } from "../transaction-explorer";
import type { Config } from "../types";
import { assetUnits, makerRates, type Maker, type Rates } from "./account";
import { dayText, exact } from "./BarChart";

function shares(position: PoolPosition, value: bigint) {
  return position.mode === "idle"
    ? exact(value, position.decimals) + " " + position.symbol
    : t("{amount} {symbol} Aave shares", {
        amount: exact(value, position.decimals + 6),
        symbol: position.symbol,
      });
}

export function Inventory({
  config,
  maker,
  disabled,
  onImport,
}: {
  config?: Config;
  maker?: Maker;
  disabled: boolean;
  onImport: () => void;
}) {
  const [rates, setRates] = useState<Rates>();
  useEffect(() => {
    setRates(undefined);
    if (!maker || !config) return;
    let active = true;
    void makerRates(config, maker.block).then((result) => {
      if (active) setRates(result);
    });
    return () => {
      active = false;
    };
  }, [config, maker]);
  return (
    <section
      className="dashboard-card maker-inventory"
      aria-labelledby="private-inventory"
    >
      <header>
        <h2 id="private-inventory">{t("Maker account")}</h2>
        {maker ? (
          <code>{shortAddress(maker.pk)}</code>
        ) : (
          <LockKeyhole size={18} />
        )}
      </header>
      {maker && config ? (
        <>
          <p>
            {t("Private balances at block {block}", {
              block: maker.block.toLocaleString("en-US"),
            })}
          </p>
          <ul>
            {config.sealPool!.positions.map((position) => {
              const id = position.id.toLowerCase();
              const balance = maker.balances.get(id);
              if (!balance) return null;
              const assets =
                position.mode === "aave" && rates
                  ? assetUnits(rates, id, balance.shares)
                  : undefined;
              return (
                <li key={id}>
                  {position.mode === "aave" ? (
                    <Sprout size={20} />
                  ) : (
                    <Coins size={20} />
                  )}
                  <div>
                    <strong>
                      {assets !== undefined
                        ? "≈ " +
                          exact(assets, position.decimals) +
                          " " +
                          position.symbol
                        : shares(position, balance.shares)}
                    </strong>
                    {assets !== undefined && (
                      <small>{shares(position, balance.shares)}</small>
                    )}
                    {balance.reserved > 0n && (
                      <small>
                        {t("Reserved · {amount}", {
                          amount: shares(position, balance.reserved),
                        })}
                      </small>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {!maker.balances.size && (
            <p>{t("No unspent notes in this account.")}</p>
          )}
          {maker.incomplete && (
            <p role="alert">
              {t(
                "A maker payment is missing. Balances and fills may be incomplete. Import a newer export.",
              )}
            </p>
          )}
          <p>
            {t("Account exported {time}", {
              time: formatUtcDateTime(maker.exportedAt / 1000),
            })}
          </p>
          <p>
            {t(
              "Import a new export after trading to update balances and fills.",
            )}
          </p>
        </>
      ) : (
        <div className="maker-locked">
          <img
            src="/illustrations/seal-privacy.webp"
            width={640}
            height={640}
            alt=""
          />
          <h3>{t("Private balances and RFQ fills")}</h3>
          <p>
            {t(
              "Open your encrypted SEAL account export here. It stays in this tab, separate from your wallet.",
            )}
          </p>
        </div>
      )}
      <button
        className={maker ? "button secondary" : "button primary"}
        type="button"
        disabled={disabled}
        onClick={onImport}
      >
        <FileUp size={17} />
        {maker ? t("Update maker account") : t("Import maker account")}
      </button>
    </section>
  );
}

export function Fills({ config, maker }: { config: Config; maker: Maker }) {
  const [limit, setLimit] = useState(10);
  const positions = new Map(
    config.sealPool!.positions.map((p) => [p.id.toLowerCase(), p]),
  );
  const side = (amount: { position: string; shares: bigint }) => {
    const p = positions.get(amount.position);
    return p ? shares(p, amount.shares) : "—";
  };
  return (
    <section
      className="dashboard-card dashboard-table maker-fills"
      aria-labelledby="maker-fills"
    >
      <header>
        <h2 id="maker-fills">
          {t("RFQ fills")} <span>{maker.fills.length}</span>
        </h2>
        <small>{formatUtcDateTime(maker.time)}</small>
      </header>
      {maker.fills.length ? (
        <table>
          <thead>
            <tr>
              <th>{t("Date (UTC)")}</th>
              <th>{t("Paid")}</th>
              <th>{t("Received")}</th>
              <th>{t("Transaction")}</th>
            </tr>
          </thead>
          <tbody>
            {maker.fills.slice(0, limit).map((fill) => {
              const link =
                !config.local &&
                transactionLink(config.chainId, fill.tx, t("RFQ fill"));
              return (
                <tr key={fill.tx + fill.index}>
                  <td data-label={t("Date (UTC)")}>{dayText(fill.day)}</td>
                  <td data-label={t("Paid")}>{side(fill.paid)}</td>
                  <td data-label={t("Received")}>{side(fill.received)}</td>
                  <td data-label={t("Transaction")}>
                    {link ? (
                      <a
                        href={link.href}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={link.label}
                      >
                        {shortAddress(fill.tx)}
                        <ArrowUpRight size={14} />
                      </a>
                    ) : (
                      <code title={fill.tx}>{shortAddress(fill.tx)}</code>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p>{t("No settled maker fills found in this export.")}</p>
      )}
      {limit < maker.fills.length && (
        <button className="text-button" onClick={() => setLimit(limit + 10)}>
          {t("Show more")}
        </button>
      )}
    </section>
  );
}
