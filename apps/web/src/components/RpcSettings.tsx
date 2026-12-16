import { appShell } from "../platform/shell";
import { useEffect, useRef, useState } from "react";
import { CircleCheck, Network } from "lucide-react";
import type { Config } from "../types";
import {
  normalizeRpcUrl,
  returnToRpcSettings,
  savedHistoryRpcUrl,
  savedRpcUrl,
  saveHistoryRpcUrl,
  saveRpcUrl,
} from "../rpc-preferences";
import { testRpcConnection } from "../rpc-diagnostics";
import { en, say, t } from "../../../shared/i18n/core";
import "./RpcSettings.css";

export function RpcSettings({
  config,
  locked = false,
}: {
  config: Config;
  locked?: boolean;
}) {
  const saved = savedRpcUrl(config);
  const [url, setUrl] = useState(saved || "");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{
    url: string;
    block: number;
    latencyMs: number;
  }>();
  const [historyUrl, setHistoryUrl] = useState(
    () => savedHistoryRpcUrl(config) || "",
  );
  const [historyError, setHistoryError] = useState("");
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
      const endpoint = normalizeRpcUrl(url || config.rpcUrl, config);
      const checked = await testRpcConnection(
        config,
        endpoint,
        controller.signal,
      );
      if (!controller.signal.aborted) setResult({ ...checked, url: endpoint });
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(
          failure instanceof Error
            ? failure.message
            : en("Connection test failed."),
        );
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const apply = () => {
    if (!result || busy || locked || !url.trim()) return;
    try {
      if (normalizeRpcUrl(url, config) !== result.url) return;
      saveRpcUrl(config, result.url);
      reload();
    } catch (failure) {
      setError((failure as Error).message);
    }
  };
  return (
    <section
      className="panel settings-panel rpc-settings"
      aria-label={t("RPC connection")}
    >
      <div className="panel-heading">
        <h2>{t("RPC connection")}</h2>
        <Network size={20} />
      </div>
      <p>
        <strong>{config.chainName}</strong> ·{" "}
        {saved
          ? t("Custom RPC active · No public fallback")
          : t("Default RPCs")}
      </p>
      <p className="fine-print">
        {appShell
          ? t(
              "Choose where SEAL reads on-chain data. This device saves your RPC for this network only. If it goes offline, change it to resume reads.",
            )
          : t(
              "Choose where this browser reads on-chain data. A custom RPC is saved only in this browser for this network. If it goes offline, reads stop until you change it.",
            )}
      </p>
      <label htmlFor="custom-rpc-url">{t("Custom RPC URL")}</label>
      <div className="rpc-url-row">
        <input
          id="custom-rpc-url"
          type={visible ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          placeholder="https://your-rpc.example"
          value={url}
          disabled={busy || locked}
          onChange={(event) => {
            setUrl(event.target.value);
            setResult(undefined);
            setError("");
          }}
        />
        <button
          className="button secondary"
          aria-label={visible ? t("Hide RPC URL") : t("Show RPC URL")}
          onClick={() => setVisible(!visible)}
        >
          {visible ? t("Hide") : t("Show")}
        </button>
      </div>
      <p className="fine-print">
        {appShell
          ? t(
              "Use an HTTPS endpoint for this network and deployment that allows requests from the app. SEAL saves the URL on this device. Keep private keys out of the URL.",
            )
          : t(
              "Use HTTPS, or http://localhost / 127.0.0.1 for a test node. The node must serve this network and deployment, and allow browser requests (CORS). API keys in the URL are stored on this device; use a browser-scoped key.",
            )}
      </p>
      <div className="rpc-actions">
        <button
          className="button secondary"
          disabled={busy || locked}
          onClick={() => void test()}
        >
          {busy ? t("Testing connection…") : t("Test connection")}
        </button>
        <button
          className="button primary"
          disabled={busy || locked || !result || !url.trim()}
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
                saveRpcUrl(config);
                reload();
              } catch (failure) {
                setError((failure as Error).message);
              }
            }}
          >
            {t("Use default RPCs")}
          </button>
        )}
      </div>
      {result && (
        <p className="rpc-connected" role="status">
          <CircleCheck size={16} aria-hidden="true" />
          {t(
            "Connected · Block {block} · Block read {ms} ms. This is one read, not a full account-load benchmark.",
            {
              block: result.block.toLocaleString(),
              ms: result.latencyMs.toLocaleString(),
            },
          )}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
      {locked && (
        <p role="status">
          {t("Finish the current transaction before changing RPCs.")}
        </p>
      )}
      <h3>{t("Pool history")}</h3>
      <p className="fine-print">
        {t(
          "SEAL works with any Ethereum RPC. This device keeps the pool’s public logs, so after the first sync it reads only new blocks. To restore from your recovery words alone, without your account file or a relayer, use an RPC that keeps the full event history since SEAL launched.",
        )}
      </p>
      {!config.rpcPolicy && (
        <>
          <label htmlFor="history-rpc-url">
            {t("RPC with full event history (optional)")}
          </label>
          <div className="rpc-url-row">
            <input
              id="history-rpc-url"
              type="password"
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="none"
              placeholder="https://your-rpc.example"
              value={historyUrl}
              disabled={busy || locked}
              onChange={(event) => {
                setHistoryUrl(event.target.value);
                setHistoryError("");
              }}
            />
            <button
              className="button secondary"
              disabled={
                busy ||
                locked ||
                historyUrl.trim() === (savedHistoryRpcUrl(config) ?? "")
              }
              onClick={() => {
                try {
                  saveHistoryRpcUrl(config, historyUrl.trim() || undefined);
                  reload();
                } catch (failure) {
                  setHistoryError((failure as Error).message);
                }
              }}
            >
              {!historyUrl.trim() && savedHistoryRpcUrl(config)
                ? t("Remove and reload")
                : t("Save and reload")}
            </button>
          </div>
        </>
      )}
      {!config.rpcPolicy && (
        <p className="fine-print">
          {t("Asked only for logs your RPC no longer has.")}
        </p>
      )}
      {historyError && (
        <p className="form-error" role="alert">
          {say(historyError)}
        </p>
      )}
      <p className="fine-print">
        {t(
          "Your RPC operator can see your IP address and public requests. Wallets, the intent service, and recovery services use their own connections. This setting does not change them or make public transactions private. Saving reloads the app; saved private account data stays on this device.",
        )}
      </p>
    </section>
  );
}
