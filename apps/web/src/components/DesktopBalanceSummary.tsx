import { ArrowUpRight, LockKeyhole } from "lucide-react";
import { say, t } from "../../../shared/i18n/core";
import { Rich } from "../../../shared/i18n/Rich";
import { money } from "../math";
import type { BalanceCardProps } from "./BalanceCard";
import { FinancialValue } from "./FinancialValue";
import { MainnetReferenceYields } from "./MainnetReferenceYields";

/** What the yield is based on, as one sentence with its link. */
function RateBasis({
  testnet,
  pool,
  noFee,
  source,
}: {
  testnet: boolean;
  pool: boolean;
  noFee: boolean;
  source: string;
}) {
  const props = {
    values: { source },
    tags: {
      a: (text: string) => (
        <a
          href="https://app.aave.com/"
          target="_blank"
          rel="noopener noreferrer"
        >
          {text} <ArrowUpRight size={11} />
        </a>
      ),
    },
  };
  if (!pool)
    return testnet ? (
      <Rich
        text="Testnet rate, not indicative of mainnet returns. Based on <a>{source}</a>"
        {...props}
      />
    ) : (
      <Rich text="Variable APY, based on <a>{source}</a>" {...props} />
    );
  if (noFee)
    return testnet ? (
      <Rich
        text="Testnet rate, not indicative of mainnet returns. Based on <a>{source}</a>. SEAL takes no fee on yield."
        {...props}
      />
    ) : (
      <Rich
        text="Variable APY, based on <a>{source}</a>. SEAL takes no fee on yield."
        {...props}
      />
    );
  return testnet ? (
    <Rich
      text="Testnet rate, not indicative of mainnet returns. Based on <a>{source}</a>."
      {...props}
    />
  ) : (
    <Rich text="Variable APY, based on <a>{source}</a>." {...props} />
  );
}

/** Labelled figures and their rate source for the portfolio, pool, or reference rates. */
export function DesktopBalanceSummary({
  rates,
  hidden,
  disconnected,
  demo = false,
  mainnetRates = demo,
  testnet = false,
  referenceConfig,
  pool = false,
  totalUsd,
  marginEquityUsd,
  loading,
  ratesLoading,
  unavailable,
  locked,
  rateSource,
  exampleRate,
  rate,
  daily,
}: BalanceCardProps & { rate?: string; daily: number }) {
  if (locked) return null;
  const simulatedReserve = Boolean(referenceConfig?.testAssets);
  const rateEntries = Object.entries(rates ?? {});
  const assetApy = (asset: string) =>
    testnet
      ? t("{asset} testnet APY", { asset })
      : t("{asset} net APY", { asset });
  return (
    <>
      <div className="balance-card-spacer" aria-hidden="true" />
      {testnet && referenceConfig ? (
        <MainnetReferenceYields config={referenceConfig} />
      ) : (
        <div className="balance-card-bottom">
          <div>
            <span>
              {!loading && disconnected
                ? assetApy(rateEntries[0]?.[0] ?? t("Asset"))
                : testnet
                  ? t("Testnet net APY")
                  : pool
                    ? t("Weighted net APY")
                    : marginEquityUsd !== undefined
                      ? t("Private balance APY")
                      : totalUsd
                        ? t("Total portfolio APY")
                        : t("Current net APY")}
            </span>
            <strong>
              {loading || (ratesLoading && !unavailable && !disconnected) ? (
                <span
                  className="balance-skeleton balance-skeleton-stat"
                  aria-hidden="true"
                />
              ) : disconnected ? (
                <FinancialValue loading={rateEntries[0]?.[1] === "Loading…"}>
                  {say(rateEntries[0]?.[1] || "—")}
                </FinancialValue>
              ) : unavailable || rate === undefined ? (
                "—"
              ) : (
                rate
              )}
            </strong>
          </div>
          <div>
            <span>
              {!loading && disconnected
                ? rateEntries[1]
                  ? assetApy(rateEntries[1][0])
                  : t("SEAL deposit fee")
                : testnet
                  ? t("Testnet estimate per day")
                  : t("Estimated per day")}
            </span>
            <strong>
              {loading ? (
                <span
                  className="balance-skeleton balance-skeleton-stat"
                  aria-hidden="true"
                />
              ) : disconnected ? (
                <FinancialValue loading={rateEntries[1]?.[1] === "Loading…"}>
                  {say(rateEntries[1]?.[1] || "0%")}
                </FinancialValue>
              ) : hidden ? (
                "••••"
              ) : ratesLoading && !unavailable ? (
                <span
                  className="balance-skeleton balance-skeleton-stat"
                  aria-hidden="true"
                />
              ) : unavailable || rate === undefined ? (
                "—"
              ) : (
                money(daily, pool ? 2 : 4)
              )}
            </strong>
          </div>
          {!pool && (
            <div>
              <span>
                {marginEquityUsd !== undefined
                  ? t("Margin positions")
                  : t("Privacy")}
              </span>
              {marginEquityUsd !== undefined ? (
                <strong>{demo ? t("Demo") : t("Public")}</strong>
              ) : (
                <strong className="card-private">
                  <LockKeyhole size={15} />
                  {demo ? t("Demo") : t("Shielded")}
                </strong>
              )}
            </div>
          )}
        </div>
      )}
      {!simulatedReserve && (
        <div className="yield-disclosure">
          {exampleRate ? (
            <span>{say(rateSource ?? "")}</span>
          ) : (
            <RateBasis
              testnet={testnet}
              pool={pool}
              noFee={mainnetRates}
              source={
                rateSource !== undefined
                  ? say(rateSource)
                  : mainnetRates
                    ? t("Aave V3 · Ethereum mainnet")
                    : t("Aave supply rates")
              }
            />
          )}
        </div>
      )}
    </>
  );
}
