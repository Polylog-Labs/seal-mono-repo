import { useCallback, useEffect, useState } from "react";
import { getAddress, isAddress, parseEther, ZeroAddress } from "ethers";
import { ArrowUpRight, LockKeyhole, Settings2 } from "lucide-react";
import { plural, t } from "../../../shared/i18n/core";
import { autoLockMinutes } from "../account-session";
import { shortAddress } from "../components/AddressAvatar";
import { CopyButton } from "../components/CopyButton";
import { addressExplorerUrl } from "../transaction-explorer";
import { tokenAmountText } from "../token-amount";
import { relayerEndpoints } from "../relayer-pool";
import { normalizeRelayerUrl } from "../relayer-preferences";
import { operatorHealth } from "../relayer-stats";
import type { Config } from "../types";
import type { Maker } from "./account";
import { FeePanel } from "./FeePanel";
import type { FeeLedger } from "./fees";
import { Dialog, ImportDialog } from "./ImportDialog";
import { Fills, Inventory } from "./Inventory";

import {
  DashboardFrame,
  DashboardHeading,
  Skeleton,
  useDashboardHistory,
} from "./DashboardFrame";

type Health = Awaited<ReturnType<typeof operatorHealth>>;

function relayerStatus(target: string, health: Health | null | undefined) {
  if (!target) return t("No relayer selected");
  if (target.startsWith("0x")) return t("Executor only");
  if (health === undefined) return t("Checking…");
  if (!health) return t("Health unavailable");
  if (health.paused) return t("Signing paused");
  if (health.funding) return t("Needs gas");
  return health.live ? t("Online") : t("Degraded");
}

function makerState(health?: Health) {
  if (health?.paper) return t("Paper trading");
  switch (health?.maker) {
    case "quoting":
      return t("Quoting");
    case "starting":
      return t("Starting");
    case "paused":
      return t("Paused");
    case "off":
      return t("Off");
    case "waiting_for_inventory":
      return t("Waiting for inventory");
    default:
      return "—";
  }
}

function GasWallet({
  label,
  chainId,
  address,
  gas,
  checking,
}: {
  label: string;
  chainId?: number;
  address?: string;
  gas?: string;
  checking: boolean;
}) {
  const wallet = address && getAddress(address);
  const explorer = wallet && chainId && addressExplorerUrl(chainId, wallet);
  return (
    <div>
      <dt>{label}</dt>
      <dd className="maker-gas" title={gas}>
        <span className="visually-hidden">{t("Gas balance")} </span>
        {checking ? (
          <Skeleton />
        ) : gas ? (
          tokenAmountText(parseEther(gas), 18, "ETH", "down")
        ) : (
          "—"
        )}
      </dd>
      <dd className="maker-address" dir="ltr">
        {checking ? (
          <Skeleton />
        ) : wallet ? (
          <CopyButton
            text={wallet}
            label={t("Copy address")}
            preview={{ value: wallet, confirmation: t("Copied") }}
            className="maker-copy"
          />
        ) : (
          "—"
        )}
        {explorer && (
          <a
            href={explorer}
            target="_blank"
            rel="noreferrer"
            aria-label={t("{label} {address} on block explorer", {
              label,
              address: wallet,
            })}
          >
            <ArrowUpRight size={17} aria-hidden="true" />
          </a>
        )}
      </dd>
    </div>
  );
}

function SelectRelayer({
  config,
  target,
  choose,
  close,
}: {
  config: Config;
  target: string;
  choose: (value: string) => void;
  close: () => void;
}) {
  const [value, setValue] = useState(target);
  const [invalid, setInvalid] = useState(false);
  return (
    <Dialog title={t("Change relayer")} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const input = value.trim();
          try {
            choose(
              input.startsWith("0x") &&
                isAddress(input) &&
                input !== ZeroAddress
                ? input.toLowerCase()
                : normalizeRelayerUrl(input, config),
            );
          } catch {
            setInvalid(true);
          }
        }}
      >
        <label>
          {t("Relayer URL or executor address")}
          <input
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setInvalid(false);
            }}
            list="relay-urls"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
          />
        </label>
        <datalist id="relay-urls">
          {relayerEndpoints(config).map(({ url }) => (
            <option key={url} value={url} />
          ))}
        </datalist>
        <p>
          {t(
            "An executor address shows fees without contacting the relayer. Switching clears private data in this tab and leaves wallet settings unchanged.",
          )}
        </p>
        {invalid && (
          <p role="alert">
            {t("Enter a relayer origin or a valid executor address.")}
          </p>
        )}
        <button
          type="submit"
          disabled={!value.trim()}
          className="button primary"
        >
          {t("View relayer")}
        </button>
      </form>
    </Dialog>
  );
}

/** Apply the wallet's idle delay to the display and any open file dialog.
 * Clear before a trip through the browser's back/forward cache, too. */
function useClearPrivate(active: boolean, clear: () => void) {
  useEffect(() => {
    if (!active) return;
    const delay = autoLockMinutes() * 60_000;
    let expires = Date.now() + delay;
    let timer: number;
    const check = () => {
      if (Date.now() >= expires) clear();
    };
    const reset = () => {
      if (Date.now() >= expires) return clear();
      expires = Date.now() + delay;
      clearTimeout(timer);
      timer = window.setTimeout(clear, delay);
    };
    reset();
    window.addEventListener("pagehide", clear);
    document.addEventListener("visibilitychange", check);
    document.addEventListener("pointerdown", reset);
    document.addEventListener("keydown", reset);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", clear);
      document.removeEventListener("visibilitychange", check);
      document.removeEventListener("pointerdown", reset);
      document.removeEventListener("keydown", reset);
    };
  }, [active, clear]);
}

function Dashboard({ config }: { config?: Config }) {
  const [selected, setTarget] = useState<string>();
  const target = selected ?? config?.relayerUrl ?? "";
  const [health, setHealth] = useState<Health | null>();
  const scan = useDashboardHistory(config, "maker");
  const { history, loading, failed, refresh, checkForUpdates } = scan;
  const [modal, setModal] = useState<"relay" | "account" | "fees">();
  const [maker, setMaker] = useState<Maker>();
  const [ledger, setLedger] = useState<FeeLedger>();
  const clear = useCallback(() => {
    setMaker(undefined);
    setLedger(undefined);
    setModal(undefined);
  }, []);
  useClearPrivate(!!(maker || ledger || modal), clear);

  const direct = target.startsWith("0x");
  const checking = !config || (!!target && !direct && health === undefined);
  const executor = direct ? target : health?.executor;
  useEffect(() => {
    if (!config || !target || direct) return;
    const controller = new AbortController();
    const { signal } = controller;
    const check = async () => {
      const next = await operatorHealth(config, target, signal).catch(
        () => null,
      );
      if (signal.aborted) return;
      setHealth(next);
      if (!next) setModal((old) => (old === "fees" ? undefined : old));
      if (next)
        setLedger((old) => (old?.executor === next.executor ? old : undefined));
    };
    void check();
    const poll = setInterval(() => {
      if (!document.hidden) void check();
    }, 30_000);
    return () => {
      controller.abort();
      clearInterval(poll);
    };
  }, [config, target, direct, refresh]);

  const status = checking ? t("Checking…") : relayerStatus(target, health);
  const online = health?.live && !health.paused && !health.funding;
  const close = () => setModal(undefined);
  const startImport = (kind: "account" | "fees") => {
    checkForUpdates();
    setModal(kind);
  };
  return (
    <>
      <DashboardHeading title={t("Relayer dashboard")} scan={scan}>
        {(maker || ledger) && (
          <button className="button secondary" onClick={clear}>
            <LockKeyhole size={16} />
            {t("Clear private data")}
          </button>
        )}
      </DashboardHeading>
      <section
        className="dashboard-card maker-health"
        aria-label={t("Relayer status")}
        aria-busy={checking}
      >
        <header>
          <div className="maker-host">
            <strong title={target}>
              {!config ? (
                <Skeleton />
              ) : direct ? (
                shortAddress(target)
              ) : (
                target.replace(/^https?:\/\//, "") || "—"
              )}
            </strong>
            <button
              className="icon-button"
              disabled={!config}
              aria-label={t("Change relayer")}
              title={t("Change relayer")}
              onClick={() => setModal("relay")}
            >
              <Settings2 size={17} />
            </button>
          </div>
          <span
            className="maker-status"
            data-tone={
              online ? "good" : health === undefined ? "neutral" : "warn"
            }
          >
            {status}
          </span>
        </header>
        <dl className="maker-wallets">
          <GasWallet
            label={
              direct ? t("Executor") : `${t("Relayer")} / ${t("Executor")}`
            }
            chainId={config?.chainId}
            address={executor}
            gas={health?.gas}
            checking={checking}
          />
          {(checking || health?.solver) && (
            <GasWallet
              label={t("Solver")}
              chainId={config?.chainId}
              address={health?.solver?.address}
              gas={health?.solver?.gas}
              checking={checking}
            />
          )}
        </dl>
        {(health?.maker || health?.quotes !== undefined) && (
          <dl className="maker-activity">
            <div>
              <dt>{t("Maker")}</dt>
              <dd>{makerState(health)}</dd>
            </div>
            <div>
              <dt>{t("Open quotes")}</dt>
              <dd>{health.quotes ?? "—"}</dd>
            </div>
          </dl>
        )}
      </section>
      <div className="dashboard-grid">
        <FeePanel
          seal={config?.sealPool}
          checking={checking}
          history={history}
          executor={executor}
          loading={loading}
          failed={failed}
          ledger={ledger?.executor === executor ? ledger : undefined}
          onImport={() => startImport("fees")}
        />
        <Inventory
          config={config}
          maker={maker}
          disabled={!history || loading || failed}
          onImport={() => startImport("account")}
        />
      </div>
      {config && maker && (
        <Fills
          key={maker.pk + maker.exportedAt}
          config={config}
          maker={maker}
        />
      )}
      {(maker || ledger) && (
        <p className="maker-timeout">
          {plural(
            autoLockMinutes(),
            "Private data clears after # minute of inactivity.",
            "Private data clears after # minutes of inactivity.",
          )}
        </p>
      )}
      {config && modal === "relay" && (
        <SelectRelayer
          config={config}
          target={target}
          close={close}
          choose={(next) => {
            if (target !== next) {
              clear();
              setHealth(undefined);
              setTarget(next);
            }
            close();
          }}
        />
      )}
      {config && history && modal === "account" && (
        <ImportDialog
          config={config}
          history={history}
          loading={loading}
          failed={failed}
          close={close}
          source={{ kind: "account", open: setMaker }}
        />
      )}
      {config && history && modal === "fees" && executor && (
        <ImportDialog
          key={executor}
          config={config}
          history={history}
          loading={loading}
          failed={failed}
          close={close}
          source={{ kind: "fees", executor, open: setLedger }}
        />
      )}
    </>
  );
}

export default function MakerPage() {
  return <DashboardFrame operator Content={Dashboard} />;
}
