import { appShell } from "../platform/shell";
import { useEffect, useRef, useState } from "react";
import type { Config } from "../types";
import {
  normalizeRelayerUrl,
  testRelayerConnection,
} from "../relayer-preferences";
import {
  MAX_USER_RELAYERS,
  RelayerCheckError,
  addUserRelayer,
  checkRelayers,
  forgetRelayerHealth,
  readRelayerStats,
  relayerEndpoints,
  removeUserRelayer,
  type RelayerEndpoint,
  type RelayerStats,
} from "../relayer-pool";
import { en, plural, say, t } from "../../../shared/i18n/core";
import "./RpcSettings.css";

type Row = RelayerEndpoint & { status: string; ok?: boolean };

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const problemText = {
  offline: en("Offline"),
  invalid: en("Another deployment"),
  mismatch: en("Reload needed"),
} as const;

/** A relayer's record in this browser, in a few words. */
export function statsText(stats: RelayerStats | undefined): string {
  if (!stats || stats.quotes + stats.failures + stats.broadcasts === 0)
    return t("No history yet");
  const parts = [
    plural(stats.quotes, "{count} quote", "{count} quotes", {
      count: stats.quotes,
    }),
  ];
  if (stats.broadcasts)
    parts.push(
      t("sent in {seconds} s", {
        seconds: Math.max(1, Math.round(stats.broadcastMs / 1000)),
      }),
    );
  if (stats.stalls)
    parts.push(
      plural(stats.stalls, "{count} stall", "{count} stalls", {
        count: stats.stalls,
      }),
    );
  if (stats.refusals)
    parts.push(
      plural(stats.refusals, "{count} refusal", "{count} refusals", {
        count: stats.refusals,
      }),
    );
  return parts.join(" · ");
}

/** Settings → Advanced: every relayer the app spreads private actions over. */
export function RelayerList({
  config,
  locked = false,
}: {
  config: Config;
  locked?: boolean;
}) {
  const [rows, setRows] = useState<Row[]>(() =>
    relayerEndpoints(config).map((entry) => ({
      ...entry,
      status: en("Checking"),
    })),
  );
  const [stats, setStats] = useState(() => readRelayerStats(config));
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ added?: string; removed?: string }>();
  const [revision, setRevision] = useState(0);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    let live = true;
    const endpoints = relayerEndpoints(config);
    setRows(endpoints.map((entry) => ({ ...entry, status: en("Checking") })));
    setStats(readRelayerStats(config));
    void checkRelayers(config).then((checked) => {
      if (!live) return;
      setRows(
        endpoints.map((entry, i) => {
          const result = checked[i];
          return result instanceof RelayerCheckError
            ? { ...entry, status: problemText[result.problem], ok: false }
            : { ...entry, status: en("Ready"), ok: true };
        }),
      );
    });
    return () => {
      live = false;
    };
  }, [config, revision]);
  if (config.preview || config.relayerTransport !== "private-queue")
    return null;
  const added = rows.filter((row) => row.source === "user").length;
  // A relayer chosen to replace the default is managed in the section above.
  const main = config.relayerUrl ? host(config.relayerUrl) : undefined;
  const add = async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    setNotice(undefined);
    try {
      const endpoint = normalizeRelayerUrl(url, config);
      await testRelayerConnection(config, endpoint, controller.signal);
      if (controller.signal.aborted) return;
      addUserRelayer(config, endpoint);
      setUrl("");
      setNotice({ added: host(endpoint) });
      setRevision((n) => n + 1);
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
  return (
    <section className="rpc-settings relayer-list" aria-label={t("Relayers")}>
      <div className="panel-heading">
        <h2>{t("Relayers")}</h2>
      </div>
      <p className="fine-print">
        {t(
          "For each private action, SEAL asks two or three of these relayers for a quote, checks its network cost against this app’s own gas reading, and picks one of the best at random. Only the relayers asked see that action. If the chosen one doesn’t send it within a minute, SEAL proves it again for another, and only one of the two can ever go through. Payment envelopes and backups go to the configured relayers. Public zkIntents go to your relay hub first and can spread between hubs.",
        )}
      </p>
      <ul className="relayer-rows">
        {rows.map((row) => (
          <li key={row.url}>
            <span className="relayer-row-host">
              <strong>{host(row.url)}</strong>
              <small>
                {row.source === "user" ? t("Added by you") : t("Default")} ·{" "}
                <span role="status" className={row.ok ? "is-ready" : undefined}>
                  {say(row.status)}
                </span>
              </small>
              <small>{statsText(stats[row.url])}</small>
            </span>
            {row.source === "user" && host(row.url) !== main && (
              <button
                className="text-button"
                disabled={busy || locked}
                aria-label={t("Remove {relayer}", { relayer: host(row.url) })}
                onClick={() => {
                  try {
                    removeUserRelayer(config, row.url);
                    forgetRelayerHealth();
                    setNotice({ removed: host(row.url) });
                    setRevision((n) => n + 1);
                  } catch (failure) {
                    setError((failure as Error).message);
                  }
                }}
              >
                {t("Remove")}
              </button>
            )}
          </li>
        ))}
      </ul>
      <label htmlFor="add-relayer-url">{t("Add a relayer")}</label>
      <div className="rpc-url-row">
        <input
          id="add-relayer-url"
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          placeholder="https://relayer.example"
          value={url}
          disabled={busy || locked || added >= MAX_USER_RELAYERS}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? "add-relayer-error" : undefined}
          onChange={(event) => {
            setUrl(event.target.value);
            setError("");
            setNotice(undefined);
          }}
        />
      </div>
      {error && (
        <p className="form-error" id="add-relayer-error" role="alert">
          {say(error)}
        </p>
      )}
      <div className="rpc-actions">
        <button
          className="button secondary"
          disabled={busy || locked || !url.trim() || added >= MAX_USER_RELAYERS}
          onClick={() => void add()}
        >
          {busy ? t("Checking relayer…") : t("Check and add")}
        </button>
      </div>
      {notice && (
        <p className="relayer-list-notice">
          {notice.added !== undefined
            ? t("Added {relayer}.", { relayer: notice.added })
            : t("Removed {relayer}.", { relayer: notice.removed ?? "" })}
        </p>
      )}
      <p className="fine-print">
        {appShell
          ? t(
              "SEAL checks each relayer for this network. Relayers see your requests, timing and IP address but can’t move your funds. This list stays on this device.",
            )
          : t(
              "Each relayer is checked against this deployment before it’s used. A relayer sees what you ask it to submit, when, and your IP address; it can’t move your funds. Saved only in this browser, for this network.",
            )}
      </p>
    </section>
  );
}
