import { useState } from "react";
import { Fuel } from "lucide-react";
import {
  PUBLIC_RPC,
  appReadsMainnet,
  checkGasStationRpc,
  normalizeGasStationRpc,
  saveGasStationRpc,
  savedGasStationRpc,
  type Chain,
} from "../../gas-station/gas-station";
import type { Config } from "../../types";
import { en, say, t } from "../../../../shared/i18n/core";
import "../RpcSettings.css";

const NAMES: Record<Chain, string> = {
  ethereum: en("Ethereum mainnet"),
  base: en("Base"),
};

function RpcField({ chain }: { chain: Chain }) {
  const [saved, setSaved] = useState(() => savedGasStationRpc(chain));
  const [url, setUrl] = useState(saved ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();
  const id = `gas-station-rpc-${chain}`;
  async function save() {
    setBusy(true);
    setMessage(undefined);
    try {
      const endpoint = normalizeGasStationRpc(url);
      await checkGasStationRpc(chain, endpoint);
      saveGasStationRpc(chain, endpoint);
      setSaved(endpoint);
      setMessage({
        error: false,
        text: en`Saved. The gas station reads ${NAMES[chain]} here.`,
      });
    } catch (failure) {
      setMessage({
        error: true,
        text:
          failure instanceof Error && failure.message !== "Failed to fetch"
            ? failure.message
            : en("Could not reach this RPC from the browser."),
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <label htmlFor={id}>
        {t("{network} RPC URL", { network: say(NAMES[chain]) })}
      </label>
      <div className="rpc-url-row">
        <input
          id={id}
          type="text"
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          placeholder={PUBLIC_RPC[chain]}
          value={url}
          disabled={busy}
          onChange={(event) => {
            setUrl(event.target.value);
            setMessage(undefined);
          }}
        />
      </div>
      <div className="rpc-actions">
        <button
          className="button secondary"
          disabled={busy || !url.trim()}
          onClick={() => void save()}
        >
          {busy ? t("Checking…") : t("Check and save")}
        </button>
        {saved && (
          <button
            className="text-button"
            disabled={busy}
            onClick={() => {
              try {
                saveGasStationRpc(chain);
                setSaved(undefined);
                setUrl("");
                setMessage({
                  error: false,
                  text: en("Using the public default."),
                });
              } catch (failure) {
                setMessage({ error: true, text: (failure as Error).message });
              }
            }}
          >
            {t("Use the public default")}
          </button>
        )}
      </div>
      {message && (
        <p
          className={message.error ? "form-error" : undefined}
          role={message.error ? "alert" : "status"}
        >
          {say(message.text)}
        </p>
      )}
    </>
  );
}

/** Where the gas station reads mainnet and Base fees. The app's own RPC setting is unchanged. */
export function GasStationRpcSettings({ config }: { config: Config }) {
  if (config.preview) return null;
  const mainnet = appReadsMainnet(config);
  return (
    <section
      className="panel settings-panel rpc-settings"
      aria-label={t("Gas station RPCs")}
    >
      <div className="panel-heading">
        <h2>{t("Gas station RPCs")}</h2>
        <Fuel size={20} />
      </div>
      <p className="fine-print">
        {mainnet
          ? t(
              "The gas station reads live fees from Ethereum mainnet and Base. On mainnet it reads Ethereum through your RPC connection above. Saved only in this browser.",
            )
          : t(
              "The gas station reads live fees from Ethereum mainnet and Base. On this network it reads them through public RPCs unless you choose your own. Saved only in this browser.",
            )}
      </p>
      {!mainnet && <RpcField chain="ethereum" />}
      <RpcField chain="base" />
      <p className="fine-print">
        {t(
          "These requests carry no account data, but the RPC operator sees them and your IP address.",
        )}
      </p>
    </section>
  );
}
