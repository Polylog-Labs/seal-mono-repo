import { appShell } from "../platform/shell";
import { useEffect, useRef, useState } from "react";
import type { Config } from "../types";
import {
  normalizeRelayerUrl,
  savedRelayerUrl,
  saveRelayerUrl,
  testRelayerConnection,
  type RelayerCheck,
} from "../relayer-preferences";
import { returnToRpcSettings } from "../rpc-preferences";
import { RelayerStatus } from "./RelayerStatus";
import { RelayerList } from "./RelayerList";
import { SettingsDashboardLink } from "./SettingsPage";
import { en, plural, say, t } from "../../../shared/i18n/core";
import "./RpcSettings.css";

const host = (url?: string) => {
  try {
    return url ? new URL(url).host : undefined;
  } catch {
    return undefined;
  }
};

function relayerLabel(current?: string, saved?: string) {
  if (!current) return t("No default relayer");
  return saved
    ? t("Custom relayer · {relayer}", { relayer: current })
    : t("Default relayer · {relayer}", { relayer: current });
}

export function RelayerDashboardPanel({ config }: { config: Config }) {
  const current = host(config.relayerUrl);
  return (
    <section
      className="panel settings-panel settings-relayer"
      aria-label={t("Relayer status")}
    >
      <div className="panel-heading">
        <div className="panel-title-group">
          <h2>{t("Relayer status")}</h2>
          {current && <RelayerStatus badge />}
        </div>
        <SettingsDashboardLink path="/relayer" />
      </div>
      <p>
        <strong>{config.chainName}</strong>
        <span>{relayerLabel(current, savedRelayerUrl(config))}</span>
      </p>
    </section>
  );
}

/** Settings → Advanced: which relayer submits private actions. */
export function RelayerSettings({
  config,
  locked = false,
}: {
  config: Config;
  locked?: boolean;
}) {
  const saved = savedRelayerUrl(config);
  const current = host(config.relayerUrl);
  const [url, setUrl] = useState(saved || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<RelayerCheck>();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  if (config.preview) return null;
  const reload = () => {
    returnToRpcSettings();
    location.reload();
  };
  const test = async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      const endpoint = normalizeRelayerUrl(url, config);
      const checked = await testRelayerConnection(
        config,
        endpoint,
        controller.signal,
      );
      if (!controller.signal.aborted) setResult(checked);
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(
          failure instanceof Error
            ? failure.message
            : en("Relayer test failed."),
        );
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const apply = () => {
    if (!result || busy || locked) return;
    try {
      if (normalizeRelayerUrl(url, config) !== result.url) return;
      saveRelayerUrl(config, result.url);
      reload();
    } catch (failure) {
      setError((failure as Error).message);
    }
  };
  return (
    <>
      <section
        className="rpc-settings relayer-settings"
        aria-label={t("Relayer")}
      >
        <div className="panel-heading">
          <h2>{t("Relayer")}</h2>
        </div>
        <p>
          <strong>{config.chainName}</strong> · {relayerLabel(current, saved)}{" "}
          {current && <RelayerStatus />}
        </p>
        <p className="fine-print">
          {t(
            "The relayer submits private actions for you and pays their gas. Use this URL to choose the relay hub that receives your public zkIntents first. If it goes offline, SEAL tries another relayer. Your own wallet works without any relayer.",
          )}
        </p>
        <label htmlFor="custom-relayer-url">{t("Relayer URL")}</label>
        <div className="rpc-url-row">
          <input
            id="custom-relayer-url"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            placeholder="https://relayer.example"
            value={url}
            disabled={busy || locked}
            aria-invalid={Boolean(error) || undefined}
            aria-describedby={error ? "custom-relayer-error" : undefined}
            onChange={(event) => {
              setUrl(event.target.value);
              setResult(undefined);
              setError("");
            }}
          />
        </div>
        {error && (
          <p className="form-error" id="custom-relayer-error" role="alert">
            {say(error)}
          </p>
        )}
        <div className="rpc-actions">
          <button
            className="button secondary"
            disabled={busy || locked || !url.trim()}
            onClick={() => void test()}
          >
            {busy ? t("Testing relayer…") : t("Test relayer")}
          </button>
          <button
            className="button primary"
            disabled={busy || locked || !result}
            onClick={apply}
          >
            {t("Save and reload")}
          </button>
          {saved && (
            <button
              className="text-button"
              disabled={busy || locked}
              onClick={() => {
                try {
                  saveRelayerUrl(config);
                  reload();
                } catch (failure) {
                  setError((failure as Error).message);
                }
              }}
            >
              {t("Reset to default")}
            </button>
          )}
        </div>
        {result && (
          <p role="status">
            {plural(
              result.operations.length,
              "Connected · serves this {network} pool · # action",
              "Connected · serves this {network} pool · # actions",
              { network: config.chainName },
            )}
          </p>
        )}
        {locked && (
          <p role="status">
            {t("Finish the current transaction before changing relayers.")}
          </p>
        )}
        <p className="fine-print">
          {appShell
            ? t(
                "A custom relayer sees your requests, timing and IP address. Its own encryption key replaces the pinned default key. It can’t move your funds. Pending payments stay with the previous relayer. Payment files still work. SEAL saves this choice on this device for this network.",
              )
            : t(
                "A custom relayer sees your requests: what you ask it to submit, when, and your IP address. It can’t move your funds. SEAL asks this relayer for its own encryption key, so the production relayer’s pinned key isn’t used. Payments waiting at the previous relayer aren’t carried over; payment files still work. Saved only in this browser, for this network.",
              )}
        </p>
      </section>
      <RelayerList config={config} locked={locked} />
    </>
  );
}
