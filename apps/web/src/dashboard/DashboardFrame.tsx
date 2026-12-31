import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type ComponentType,
} from "react";
import { ArrowUpRight, ChevronDown, RefreshCw } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { shortAddress } from "../components/AddressAvatar";
import { AppBrand } from "../components/AppBrand";
import { LanguageMenu } from "../components/LanguageMenu";
import { loadDeploymentCatalog, selectDeployment } from "../config";
import { formatUtcDateTime } from "../date-time";
import { withCustomRpc } from "../rpc-preferences";
import { withCustomRelayer } from "../relayer-preferences";
import type { Config } from "../types";
import { readHistory, type History } from "./history";
import "./dashboard.css";

export function DashboardSelect(props: ComponentProps<"select">) {
  return (
    <span className="dashboard-select">
      <select {...props} />
      <ChevronDown aria-hidden="true" size={16} />
    </span>
  );
}

export function Skeleton() {
  return (
    <span aria-hidden="true" className="balance-skeleton dashboard-skeleton" />
  );
}

export function useDashboardHistory(
  config: Config | undefined,
  page: "maker" | "stats",
) {
  const [history, setHistory] = useState<History>();
  const lastScan = useRef<{ at: number; history: History }>(undefined);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!config) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setFailed(false);
    void readHistory(config, page, signal, lastScan.current?.history)
      .then(
        (result) => {
          if (signal.aborted) return;
          lastScan.current = { at: Date.now(), history: result };
          setHistory(result);
        },
        () => {
          if (!signal.aborted) setFailed(true);
        },
      )
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [config, page, refresh]);

  const sync = () => {
    setLoading(true);
    setRefresh((value) => value + 1);
  };
  const checkForUpdates = () => {
    // An export can include activity newer than a tab left open.
    if (lastScan.current && Date.now() - lastScan.current.at > 15_000) sync();
  };
  return { history, loading, failed, refresh, sync, checkForUpdates };
}

export function DashboardHeading({
  title,
  scan,
  children,
}: {
  title: string;
  scan: ReturnType<typeof useDashboardHistory>;
  children?: ReactNode;
}) {
  const { history, loading, failed, sync } = scan;
  return (
    <>
      <div className="dashboard-heading">
        <div>
          <h1>{title}</h1>
          <p role="status">
            {loading
              ? t("Syncing pool history…")
              : history &&
                t("Block {block} · {time}", {
                  block: history.view.head.number.toLocaleString("en-US"),
                  time: formatUtcDateTime(history.view.time),
                })}
          </p>
        </div>
        {children}
        <button className="button secondary" disabled={loading} onClick={sync}>
          <RefreshCw size={16} />
          {t("Refresh")}
        </button>
      </div>
      {failed && (
        <p role="alert">
          {t(
            "Pool history could not be updated. Check the network and refresh.",
          )}
        </p>
      )}
    </>
  );
}

export function DashboardFrame({
  operator = false,
  Content,
}: {
  operator?: boolean;
  Content: ComponentType<{ config?: Config }>;
}) {
  const title = operator ? t("Relayer dashboard") : t("Pool stats");

  const [networks, setNetworks] = useState<Config[]>();
  const [initial, setInitial] = useState<Config>();
  const [selection, setSelection] = useState<Config>();
  const config = selection ?? initial;
  const [error, setError] = useState(false);
  useEffect(() => {
    document.title = title + " · SEAL";
  }, [title]);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(12_000),
    ]);
    void loadDeploymentCatalog(signal)
      .then((catalog) => {
        if (controller.signal.aborted) return;
        const selected = selectDeployment(catalog);
        const list = catalog.deployments
          .filter((c) => !c.preview && c.sealPool)
          .map((c) => withCustomRpc(operator ? withCustomRelayer(c) : c));
        setNetworks(list);
        setInitial(
          list.find((c) => c.deploymentId === selected.deploymentId) ?? list[0],
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [operator]);
  return (
    <div className="dashboard-page">
      <header>
        <AppBrand navigate={() => location.assign("/")} celebration={0} />
        <a className="dashboard-switch" href={operator ? "/stats" : "/relayer"}>
          {operator ? t("Pool stats") : t("Relayer dashboard")}
        </a>
        <LanguageMenu />
        <a className="button secondary" href="/">
          {t("Open wallet")} <ArrowUpRight size={17} />
        </a>
      </header>
      <main>
        {!error && (!networks || config) ? (
          <>
            <div className="dashboard-network">
              {!config || !networks ? (
                <Skeleton />
              ) : networks.length > 1 ? (
                <DashboardSelect
                  aria-label={t("Network")}
                  value={config.deploymentId}
                  onChange={(e) =>
                    setSelection(
                      networks.find((c) => c.deploymentId === e.target.value),
                    )
                  }
                >
                  {networks.map((c) => (
                    <option key={c.deploymentId} value={c.deploymentId}>
                      {c.chainName}
                    </option>
                  ))}
                </DashboardSelect>
              ) : (
                config.chainName
              )}
              {config ? (
                <span title={config.pool}>
                  {t("Pool {address}", { address: shortAddress(config.pool) })}
                </span>
              ) : (
                <Skeleton />
              )}
            </div>
            {/* Remount only on a network switch, clearing the previous network's private data. */}
            <Content key={selection?.deploymentId} config={config} />
          </>
        ) : (
          <section className="dashboard-card">
            <h1>{title}</h1>
            {error ? (
              <>
                <p role="alert">{t("Couldn’t load the network settings.")}</p>
                <button
                  className="button secondary"
                  onClick={() => location.reload()}
                >
                  {t("Try again")}
                </button>
              </>
            ) : (
              <p>
                {t(
                  "This page needs a live pool. This build only has a sandbox.",
                )}
              </p>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
