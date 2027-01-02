import { useId, useMemo, useSyncExternalStore } from "react";
import { t } from "../../../shared/i18n/core";
import { iPhoneApp } from "../platform/shell";
import { navigation } from "./navigation";

type Feature = "margin" | "leverage" | "candles";
const eventName = "seal:trading";
const temporary = new Map<string, boolean>();

function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith(eventName + ":")) listener();
  };
  window.addEventListener("storage", storage);
  window.addEventListener(eventName, listener);
  return () => {
    window.removeEventListener("storage", storage);
    window.removeEventListener(eventName, listener);
  };
}

function key(sandbox: boolean, feature: Feature) {
  return eventName + (sandbox ? ":sandbox:" : ":live:") + feature;
}

function useEnabled(sandbox: boolean, feature: Feature) {
  const name = key(sandbox, feature);
  return useSyncExternalStore(
    subscribe,
    () => {
      if (temporary.has(name)) return temporary.get(name)!;
      try {
        return localStorage.getItem(name) === "on";
      } catch {
        return false;
      }
    },
    () => false,
  );
}

export function useCandlePreference(sandbox: boolean) {
  return useEnabled(sandbox, "candles");
}

/** Sandbox choices never opt a real account into trading. URL fragments
 * and native navigation commands must respect the same list as the sidebar. */
export function useTradingSettings(sandbox: boolean, available: boolean) {
  const margin = useEnabled(sandbox, "margin") && available;
  const loopAvailable = available && !iPhoneApp();
  const leverage = useEnabled(sandbox, "leverage") && loopAvailable;
  const candles = useCandlePreference(sandbox);
  const pages = useMemo(
    () =>
      navigation
        .map((item) => item.page)
        .filter((page) =>
          page === "margin" ? margin : page === "leverage" ? leverage : true,
        ),
    [margin, leverage],
  );
  function toggle(feature: Feature) {
    const name = key(sandbox, feature);
    const enabled = !{ margin, leverage, candles }[feature];
    try {
      if (enabled) localStorage.setItem(name, "on");
      else localStorage.removeItem(name);
      temporary.delete(name);
    } catch {
      temporary.set(name, enabled);
    }
    window.dispatchEvent(new Event(eventName));
  }
  return { available, loopAvailable, margin, leverage, candles, pages, toggle };
}

type TradingPreferences = ReturnType<typeof useTradingSettings>;

export function TradingSettings({ trading }: { trading: TradingPreferences }) {
  const id = useId();
  if (!trading.available) return null;
  function row(feature: Feature, name: string, description: string) {
    const label = id + feature;
    return (
      <div className="setting-row">
        <div>
          <strong id={label}>{name}</strong>
          <p id={label + "-hint"}>{description}</p>
        </div>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={trading[feature]}
          aria-labelledby={label}
          aria-describedby={label + "-hint"}
          onClick={() => trading.toggle(feature)}
        >
          <span aria-hidden="true" />
        </button>
      </div>
    );
  }
  return (
    <section className="panel settings-panel" aria-labelledby={id}>
      <div className="panel-heading">
        <h2 id={id}>{t("Advanced trading")}</h2>
      </div>
      {row(
        "margin",
        t("Margin"),
        t("Go long or short with assets borrowed on Aave."),
      )}
      {trading.loopAvailable &&
        row(
          "leverage",
          t("Looped yield"),
          t("Borrow WETH against wstETH to increase staking exposure."),
        )}
      {(trading.margin || trading.leverage) &&
        row(
          "candles",
          t("Candlestick charts"),
          t(
            "Load seven days of prices from GeckoTerminal. It sees your IP address and the selected pool. Leave this off for on-chain charts.",
          ),
        )}
      <p className="fine-print">
        {t(
          "Leverage carries liquidation risk. Hiding a page leaves positions open. Turn it back on to manage them.",
        )}
      </p>
    </section>
  );
}
