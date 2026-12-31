import { CloseLabel } from "./CloseLabel";
import { popupType } from "../../../shared/apple-webkit";
import { useEffect, useId, useRef, useState } from "react";
import {
  ArrowUpRight,
  BookOpen,
  ChevronRight,
  Layers,
  Radio,
} from "lucide-react";
import { shortAddress } from "./AddressAvatar";
import type { Config } from "../types";
import {
  intentDirectory,
  intentFallbacks,
  type IntentDirectory,
} from "../intent-directory";
import { readRelayerInfo, type RelayerEndpoint } from "../relayer-pool";
import { FILL_BLOCKS, relayBookHealth, verifiedFills } from "../relayer-stats";
import { accountRpc } from "../rpc";
import { appShell } from "../platform/shell";
import { addressExplorerUrl, transactionLink } from "../transaction-explorer";
import { en, plural, say, t } from "../../../shared/i18n/core";
import "./RelayersPage.css";

const fillWindow = () =>
  t("Latest {blocks} finalized blocks", {
    blocks: FILL_BLOCKS.toLocaleString(),
  });

type Fills = Awaited<ReturnType<typeof verifiedFills>>;

type Inspection = { url: string; fills: Fills; trigger: HTMLButtonElement };

function FillEvidence({
  config,
  inspection,
  close,
}: {
  config: Config;
  inspection: Inspection;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      dialog.close();
      inspection.trigger.focus({ preventScroll: true });
    };
  }, [inspection]);
  const { url, fills } = inspection;
  // The count is emphasized, wherever each language puts it.
  const [before, after] = plural(
    fills.count,
    "{count} verified fill",
    "{count} verified fills",
    { count: "\n" },
  ).split("\n");
  const addresses = [
    {
      label: t("Intent adapter"),
      value: config.walletDeployment!.intents!,
      events: true,
    },
    { label: t("Solver contract"), value: fills.solver.contract },
    { label: t("Transaction sender"), value: fills.solver.filler },
  ];
  return (
    <dialog
      ref={ref}
      className="relay-evidence-dialog"
      aria-labelledby={title}
      onCancel={close}
      onClick={(event) => {
        if (event.target === ref.current) {
          const bounds = ref.current.getBoundingClientRect();
          if (
            event.clientX < bounds.left ||
            event.clientX > bounds.right ||
            event.clientY < bounds.top ||
            event.clientY > bounds.bottom
          )
            close();
        }
      }}
    >
      <header>
        <div>
          <h2 id={title}>{t("Fill evidence")}</h2>
          <p>{new URL(url).host}</p>
        </div>
        <button
          className="icon-button"
          aria-label={t("Close evidence")}
          type="button"
          onClick={close}
        >
          <CloseLabel size={18} />
        </button>
      </header>
      <div className="relay-evidence-body">
        <p className="relay-result">
          {before}
          <strong>{fills.count.toLocaleString()}</strong>
          {after}
        </p>
        <dl>
          <div>
            <dt>{t("Finalized blocks")}</dt>
            <dd>
              {fills.first.toLocaleString()} – {fills.last.toLocaleString()}
            </dd>
          </div>
          {addresses.map(({ label, value, events }) => {
            const explorer = addressExplorerUrl(config.chainId, value);
            return (
              <div key={label}>
                <dt>{label}</dt>
                <dd>
                  {explorer ? (
                    <a
                      href={explorer + (events ? "#events" : "")}
                      target="_blank"
                      rel="noreferrer"
                      title={value}
                      aria-label={t("{label} {address} on block explorer", {
                        label,
                        address: value,
                      })}
                    >
                      <code>{shortAddress(value)}</code>
                      <ArrowUpRight size={13} />
                    </a>
                  ) : (
                    <code>{value}</code>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
        {fills.evidence.length === 0 ? (
          <p className="relay-evidence-note">
            {t("No matching IntentFilled events in this block range.")}
          </p>
        ) : (
          <>
            <h3>{t("Transactions")}</h3>
            <ul>
              {fills.evidence.map(({ hash, count }) => {
                const link = transactionLink(
                  config.chainId,
                  hash,
                  t("Verify fill transaction"),
                );
                return (
                  <li key={hash}>
                    {link ? (
                      <a
                        href={link.href}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={link.label}
                      >
                        <code>{shortAddress(hash)}</code>
                        <ArrowUpRight size={13} />
                      </a>
                    ) : (
                      <code>{hash}</code>
                    )}
                    <span>{plural(count, "# fill", "# fills")}</span>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </dialog>
  );
}

function StatsCells({
  config,
  endpoint,
  inspect,
  primary,
  directory,
}: {
  config: Config;
  endpoint: RelayerEndpoint;
  inspect: (inspection: Inspection) => void;
  primary?: boolean;
  directory?: IntentDirectory;
}) {
  const [markup, setMarkup] = useState<string>();
  const [open, setOpen] = useState<number>();
  const [fills, setFills] = useState<Fills>();
  const [checking, setChecking] = useState(true);
  const { url, source, pinnedKey } = endpoint;
  useEffect(() => {
    if (!directory) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      let nextMarkup: string | undefined;
      let nextOpen: number | undefined;
      try {
        const info = primary
          ? directory?.primary
          : await readRelayerInfo(
              config,
              { url, source, pinnedKey },
              { signal },
            );
        signal.throwIfAborted();
        if (
          !info ||
          (info.intentAdapter &&
            info.intentAdapter.toLowerCase() !==
              config.walletDeployment?.intents?.toLowerCase())
        ) {
          setFills(undefined);
          return;
        }
        nextMarkup = info.gasMarkup;
        setMarkup(nextMarkup);
        const health = await relayBookHealth(config, url, signal);
        signal.throwIfAborted();
        nextOpen = health.open;
        setOpen(nextOpen);
        const adapter = config.walletDeployment?.intents;
        const stats =
          health.solver && adapter && info.intentAdapter
            ? await verifiedFills(
                accountRpc(config),
                adapter,
                config.walletDeployment!.fromBlock,
                health.solver,
                signal,
              )
            : undefined;
        if (!signal.aborted) setFills(stats);
      } catch {
        if (!signal.aborted) setFills(undefined);
      } finally {
        if (!signal.aborted) {
          setMarkup(nextMarkup);
          setOpen(nextOpen);
          setChecking(false);
        }
      }
    }
    void read();
    return () => controller.abort();
  }, [config, directory, primary, url, source, pinnedKey]);
  return (
    <>
      <td data-label={t("zkIntents filled")}>
        {checking ? (
          "…"
        ) : fills ? (
          <button
            type="button"
            className="relay-fill-count"
            aria-haspopup={popupType("dialog")}
            aria-label={plural(
              fills.count,
              "{count} fill in the latest {blocks} finalized blocks, view onchain evidence",
              "{count} fills in the latest {blocks} finalized blocks, view onchain evidence",
              { count: fills.count, blocks: FILL_BLOCKS.toLocaleString() },
            )}
            onClick={(event) =>
              inspect({ url, fills, trigger: event.currentTarget })
            }
          >
            {fills.count.toLocaleString()}
            <ChevronRight size={14} />
          </button>
        ) : (
          t("Unavailable")
        )}
        <span className="relay-fill-window">{fillWindow()}</span>
      </td>
      <td data-label={t("Open orders")}>
        {open === undefined ? (
          "—"
        ) : (
          <a
            href={url + "/relay/health"}
            target="_blank"
            rel="noreferrer"
            title={t("View the relayer’s order book count")}
          >
            {open.toLocaleString()}
            <ArrowUpRight size={12} aria-hidden="true" />
          </a>
        )}
      </td>
      <td data-label={t("Gas markup")}>
        {markup === undefined ? (
          "—"
        ) : (
          <a
            href={url + "/relay/info"}
            target="_blank"
            rel="noreferrer"
            title={t("View the relayer’s pricing policy")}
          >
            {markup}
            <ArrowUpRight size={12} aria-hidden="true" />
          </a>
        )}
      </td>
    </>
  );
}

export function RelayersPage({ config }: { config: Config }) {
  const [inspection, setInspection] = useState<Inspection>();
  const [directory, setDirectory] = useState<IntentDirectory>();
  useEffect(() => {
    let active = true;
    setDirectory(undefined);
    const refresh = () =>
      void intentDirectory(config).then((list) => {
        if (active) setDirectory(list);
      });
    refresh();
    const timer = setInterval(refresh, 60_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [config]);
  const hub = config.walletDeployment?.intents && config.relayerUrl;
  const peers = intentFallbacks(config, directory ?? { peers: [] });
  const status = !directory
    ? en("Checking…")
    : directory.primary
      ? en("Reachable")
      : directory.problem?.problem === "mismatch"
        ? en("Key changed")
        : directory.problem?.problem === "invalid"
          ? en("Incompatible")
          : en("Unavailable");
  const rows = hub
    ? [
        {
          endpoint: { url: hub, source: "deployment" } as RelayerEndpoint,
          primary: true,
          status,
        },
        ...peers.map((endpoint) => ({
          endpoint,
          primary: false,
          status: directory?.peers.includes(endpoint.url)
            ? directory.cached
              ? en("Previously connected")
              : en("Connected to hub")
            : en("Configured"),
        })),
      ]
    : [];
  return (
    <RelayDirectory
      rows={rows.map(({ endpoint, primary, status }) => ({
        url: endpoint.url,
        primary,
        status: say(status),
        live: status === "Reachable" || status === "Connected to hub",
        stats: (
          <StatsCells
            config={config}
            endpoint={endpoint}
            primary={primary}
            directory={directory}
            inspect={setInspection}
          />
        ),
      }))}
    >
      {inspection && (
        <FillEvidence
          config={config}
          inspection={inspection}
          close={() => setInspection(undefined)}
        />
      )}
    </RelayDirectory>
  );
}

/** The sandbox supplies its own cells and never mounts the live readers. */
export function RelayDirectory({
  rows,
  example,
  children,
}: {
  rows: {
    url: string;
    primary: boolean;
    status: string;
    live?: boolean;
    stats: React.ReactNode;
  }[];
  example?: string;
  children?: React.ReactNode;
}) {
  return (
    <section className="intent-directory" aria-labelledby="relay-heading">
      <header className="relay-heading">
        <h2 id="relay-heading">{t("Relayers")}</h2>
        {!appShell && !example && (
          <a
            className="relay-guide"
            href="/relayer"
            target="_blank"
            rel="noreferrer"
          >
            {t("Relayer dashboard")}
            <ArrowUpRight size={14} />
          </a>
        )}
        <a
          className="relay-guide"
          href="https://docs.sealpool.app/protocol/relayer-operations/"
          target="_blank"
          rel="noreferrer"
        >
          <BookOpen size={15} />
          {t("Run your own relayer")}
          <ArrowUpRight size={14} />
        </a>
      </header>
      <div className="relay-directory-panel">
        <table aria-label={t("Public zkIntent relayers")}>
          <thead>
            <tr>
              <th scope="col">{t("Endpoint")}</th>
              <th scope="col">{t("Status")}</th>
              <th scope="col">
                {t("zkIntents filled")}
                <span className="relay-fill-window">
                  {example ? t("Demo") : fillWindow()}
                </span>
              </th>
              <th scope="col">{t("Open orders")}</th>
              <th scope="col">{t("Gas markup")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ url, primary, status, stats, live }) => (
              <tr key={url}>
                <th scope="row">
                  <div className="relay-identity">
                    <span className="relay-icon">
                      <Radio size={18} />
                    </span>
                    <div>
                      <span className="relay-url">{url}</span>
                      <small>
                        {primary ? t("Primary hub") : t("Fallback")}
                      </small>
                    </div>
                  </div>
                </th>
                <td className="relay-status-cell">
                  <span className="relay-status" data-live={live ?? false}>
                    {status}
                  </span>
                </td>
                {stats}
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={5} className="relay-empty">
                  {t("No relay hub configured for this network.")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {rows.length > 0 && (
          <p className="relay-source-note">
            <Layers size={14} aria-hidden="true" />
            <span>
              {example ?? (
                <>
                  {t("Fills verified onchain.")}{" "}
                  <span>
                    {t("Relayers report open orders and gas markup.")}
                  </span>
                </>
              )}
            </span>
          </p>
        )}
      </div>
      {children}
    </section>
  );
}
