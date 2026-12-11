import { useMemo } from "react";
import type { Config } from "../types";
import { usePreviewRates } from "../preview/use-preview-rates";
import { apyFromApr } from "../math";
import { FinancialValue } from "./FinancialValue";
import { t } from "../../../shared/i18n/core";

/** Display-only context. Never used to value, accrue or spend testnet assets. */
export function MainnetReferenceYields({ config }: { config: Config }) {
  const reference = useMemo(() => ({ ...config, chainId: 1 }), [config]);
  const { rates, loading, stale } = usePreviewRates(reference);
  return (
    <div className="balance-card-bottom reference-yields">
      {config.tokens
        .filter((token) => token.mode !== "idle")
        .slice(0, 2)
        .map((token) => {
          const rate = rates.find((rate) => rate.symbol === token.symbol);
          return (
            <div key={token.symbol}>
              <span>
                {t("{asset} · Mainnet reference APY", { asset: token.symbol })}
              </span>
              <strong>
                <FinancialValue
                  loading={loading && !rate}
                  available={Boolean(rate)}
                >
                  {rate
                    ? `${(apyFromApr(rate.apr) * 100).toFixed(2)}%`
                    : undefined}
                </FinancialValue>
              </strong>
            </div>
          );
        })}
      <p>
        {stale
          ? t(
              "Aave V3 · Ethereum · No SEAL yield fee · Saved rates. Reference only; test tokens earn at Sepolia rates.",
            )
          : t(
              "Aave V3 · Ethereum · No SEAL yield fee. Reference only; test tokens earn at Sepolia rates.",
            )}
      </p>
    </div>
  );
}
