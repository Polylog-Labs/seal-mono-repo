import { useEffect, useState } from "react";
import {
  Activity,
  Coins,
  ExternalLink,
  Globe,
  Layers,
  Network,
  RefreshCw,
  Server,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { dateLocale, say, t } from "../../../../shared/i18n/core";
import "./status.css";

/** What the relayer reports at `/relay/health`; every field is optional until it ships. */
type Health = {
  ok?: boolean;
  version?: string;
  commit?: string;
  chainId?: string | number;
  pool?: string;
  mode?: string;
  uptimeSeconds?: number;
  head?: { number?: number; ageSeconds?: number };
  executor?: {
    address?: string;
    balanceEth?: string | number;
    nonce?: number;
    unresolvedSigned?: number;
    fundingRequired?: boolean;
  };
  solver?: {
    state?: string;
    contract?: string;
    address?: string;
    balanceEth?: string | number;
    reason?: string;
  };
  book?: { open?: number; lastSweepAt?: number; lastError?: string };
  deferred?: { count?: number };
  actions?: {
    /** Totals (`confirmed`, `failed`, `inFlight`) or, later, counts per operation. */
    last24h?: Record<string, number | { ok?: number; failed?: number }>;
    lastSuccessAt?: number;
    lastFailureAt?: number;
    lastFailureReason?: string;
  };
  operations?: string[];
  executorAddress?: string;
};
type Check = {
  name: string;
  /** null: that mirror is not enabled on this relayer. */
  ok: boolean | null;
  latencyMs?: number | null;
  /** null with detail "checking": the first round has not reached it yet. */
  checkedAt?: number | null;
  detail?: string | null;
};
type Tone = "good" | "warn" | "bad" | "unknown";

const POLL_MS = 15_000;
const short = (value?: string) =>
  value && value.length > 12
    ? `${value.slice(0, 6)}…${value.slice(-4)}`
    : value;
/** An address on the chain's block explorer: Etherscan on mainnet, Sepolia Etherscan otherwise. */
export const explorerAddressUrl = (chainId: number, address: string) =>
  `${chainId === 1 ? "https://etherscan.io" : "https://sepolia.etherscan.io"}/address/${address}`;

/** A shortened address that opens on the explorer, or a dash when none is reported. */
export function AddressLink({
  chainId,
  address,
}: {
  chainId: number;
  address?: string;
}) {
  if (!address) return "—";
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return short(address);
  return (
    <a
      className="status-address"
      href={explorerAddressUrl(chainId, address)}
      target="_blank"
      rel="noopener noreferrer"
      title={address}
    >
      {short(address)}
      <ExternalLink size={12} aria-hidden="true" />
    </a>
  );
}
const eth = (value?: string | number) =>
  value === undefined ? "—" : `${Number(value).toFixed(4)} ETH`;
const ago = (seconds?: number) =>
  seconds === undefined
    ? "—"
    : seconds < 90
      ? t("{seconds} s", { seconds: Math.round(seconds) })
      : seconds < 5400
        ? t("{minutes} min", { minutes: Math.round(seconds / 60) })
        : t("{hours} h", { hours: Math.round(seconds / 3600) });
const timeAgo = (seconds: number) =>
  seconds < 90
    ? t("{seconds} s ago", { seconds: Math.round(seconds) })
    : seconds < 5400
      ? t("{minutes} min ago", { minutes: Math.round(seconds / 60) })
      : t("{hours} h ago", { hours: Math.round(seconds / 3600) });

async function timed<T>(request: () => Promise<T>) {
  const start = performance.now();
  const value = await request();
  return { value, latencyMs: Math.round(performance.now() - start) };
}

async function json(url: string, init?: RequestInit) {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`${response.status}`);
  return response.json();
}

/**
 * Live status of the services SEAL depends on: the relayer (executor, solver, order book),
 * the chain RPC, and the mirrors the relayer checks for us (Tor and IPFS cannot be probed
 * from a browser). Everything is read-only and polled every 15 seconds.
 */
export function StatusPage({
  relayerUrl,
  rpcUrl,
  chainId,
  pool,
}: {
  relayerUrl?: string;
  rpcUrl?: string;
  chainId: number;
  pool: string;
}) {
  const [health, setHealth] = useState<Health>();
  const [healthSource, setHealthSource] = useState<"health" | "info">();
  const [relayer, setRelayer] = useState<{ ok: boolean; latencyMs?: number }>();
  const [checks, setChecks] = useState<Check[]>();
  const [mirror, setMirror] = useState<{
    onionAddress?: string | null;
    ipfsCid?: string | null;
  }>();
  const [rpc, setRpc] = useState<{
    ok: boolean;
    latencyMs?: number;
    block?: number;
    ageSeconds?: number;
  }>();
  const [updatedAt, setUpdatedAt] = useState<number>();
  const [refreshing, setRefreshing] = useState(false);

  async function refresh() {
    setRefreshing(true);
    await Promise.all([
      (async () => {
        if (!relayerUrl) return setRelayer({ ok: false });
        try {
          const { value, latencyMs } = await timed(() =>
            json(`${relayerUrl}/relay/health`),
          );
          setHealth(value);
          setHealthSource("health");
          setRelayer({ ok: value.ok !== false, latencyMs });
        } catch {
          try {
            const { value, latencyMs } = await timed(() =>
              json(`${relayerUrl}/relay/info`),
            );
            setHealth({ ...value, executor: { address: value.executor } });
            setHealthSource("info");
            setRelayer({ ok: true, latencyMs });
          } catch {
            setHealth(undefined);
            setRelayer({ ok: false });
          }
        }
      })(),
      (async () => {
        if (!relayerUrl) return;
        try {
          const value = await json(`${relayerUrl}/relay/checks`);
          setChecks(Array.isArray(value.checks) ? value.checks : undefined);
          setMirror({
            onionAddress: value.onionAddress,
            ipfsCid: value.ipfsCid,
          });
        } catch {
          setChecks(undefined);
        }
      })(),
      (async () => {
        if (!rpcUrl) return setRpc({ ok: false });
        try {
          const { value, latencyMs } = await timed(() =>
            json(rpcUrl, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "eth_getBlockByNumber",
                params: ["latest", false],
              }),
            }),
          );
          const block = value.result;
          setRpc({
            ok: Boolean(block),
            latencyMs,
            block: block ? Number(block.number) : undefined,
            ageSeconds: block
              ? Math.max(0, Date.now() / 1000 - Number(block.timestamp))
              : undefined,
          });
        } catch {
          setRpc({ ok: false });
        }
      })(),
    ]);
    setUpdatedAt(Date.now());
    setRefreshing(false);
  }

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relayerUrl, rpcUrl]);

  const samePool =
    !health?.pool || health.pool.toLowerCase() === pool.toLowerCase();
  const solverState = health?.solver?.state;
  const relayerTone: Tone =
    relayer === undefined || !relayerUrl
      ? "unknown"
      : !relayer.ok
        ? "bad"
        : !samePool
          ? "bad"
          : health?.executor?.fundingRequired
            ? "warn"
            : "good";
  const solverTone: Tone = !solverState
    ? "unknown"
    : solverState === "ready"
      ? "good"
      : "warn";
  const rpcTone: Tone =
    rpc === undefined
      ? "unknown"
      : !rpc.ok
        ? "bad"
        : (rpc.ageSeconds ?? 0) > 120
          ? "warn"
          : "good";
  const checkTone = (name: string): Tone => {
    const check = checks?.find((entry) => entry.name === name);
    return !check || check.ok === null || check.checkedAt == null
      ? "unknown"
      : check.ok
        ? "good"
        : "bad";
  };
  const tones = [relayerTone, rpcTone, solverTone];
  const overall: Tone = tones.includes("bad")
    ? "bad"
    : tones.includes("warn")
      ? "warn"
      : tones.every((tone) => tone === "good")
        ? "good"
        : "unknown";
  const actions = Object.entries(health?.actions?.last24h ?? {});
  const failures = actions.reduce(
    (sum, [key, value]) =>
      sum +
      (typeof value === "number"
        ? key === "failed"
          ? value
          : 0
        : (value.failed ?? 0)),
    0,
  );
  const actionLabel = (key: string) =>
    ({
      confirmed: t("Confirmed"),
      failed: t("Failed"),
      inFlight: t("In flight"),
    })[key] ?? key;

  return (
    <div className="status-page">
      <header className="status-header">
        <div>
          <h2>{t("SEAL status")}</h2>
          <p className={`status-overall is-${overall}`}>
            <span className="status-dot" />
            {
              {
                good: t("All systems operational"),
                warn: t("Running with warnings"),
                bad: t("Service disruption"),
                unknown: t("Checking…"),
              }[overall]
            }
          </p>
        </div>
        <button
          type="button"
          className="button secondary status-refresh"
          onClick={() => void refresh()}
          disabled={refreshing}
        >
          <RefreshCw size={15} aria-hidden="true" />
          {updatedAt
            ? t("Updated {time}", {
                time: new Date(updatedAt).toLocaleTimeString(dateLocale()),
              })
            : t("Refresh")}
        </button>
      </header>

      <section className="status-grid" aria-label={t("Services")}>
        <StatusCard
          icon={<Server size={18} />}
          title={t("Relayer")}
          tone={relayerTone}
          state={
            !relayerUrl
              ? t("Not configured")
              : relayer === undefined
                ? t("Checking")
                : !relayer.ok
                  ? t("Unreachable")
                  : !samePool
                    ? t("Wrong pool")
                    : t("Live")
          }
          rows={[
            [
              t("Endpoint"),
              relayerUrl ? new URL(relayerUrl).host : t("Not configured"),
            ],
            [
              t("Response"),
              relayer?.latencyMs ? `${relayer.latencyMs} ms` : "—",
            ],
            [
              t("Version"),
              health?.version ??
                (healthSource === "info" ? t("Not reported") : "—"),
            ],
            [t("Uptime"), ago(health?.uptimeSeconds)],
            [t("Mode"), health?.mode ?? "—"],
            [
              t("Pool"),
              <AddressLink chainId={chainId} address={health?.pool} />,
            ],
          ]}
        />
        <StatusCard
          icon={<Wallet size={18} />}
          title={t("Executor")}
          tone={
            !health?.executor?.address
              ? "unknown"
              : health.executor.fundingRequired
                ? "warn"
                : "good"
          }
          state={
            health?.executor?.fundingRequired
              ? t("Needs funding")
              : health?.executor?.address
                ? t("Funded")
                : "—"
          }
          rows={[
            [
              t("Address"),
              <AddressLink
                chainId={chainId}
                address={health?.executor?.address}
              />,
            ],
            [t("Balance"), eth(health?.executor?.balanceEth)],
            [t("Nonce"), health?.executor?.nonce ?? "—"],
            [t("Unconfirmed"), health?.executor?.unresolvedSigned ?? "—"],
          ]}
        />
        <StatusCard
          icon={<Coins size={18} />}
          title={t("Solver")}
          tone={solverTone}
          state={
            solverState === "ready"
              ? t("Filling intents")
              : solverState
                ? t("Not filling")
                : t("Not reported")
          }
          rows={[
            [
              t("Contract"),
              <AddressLink
                chainId={chainId}
                address={health?.solver?.contract}
              />,
            ],
            [
              t("Filler"),
              <AddressLink
                chainId={chainId}
                address={health?.solver?.address}
              />,
            ],
            [t("Balance"), eth(health?.solver?.balanceEth)],
            ...(health?.solver?.reason
              ? ([[t("Reason"), say(health.solver.reason)]] as [
                  string,
                  string,
                ][])
              : []),
          ]}
        />
        <StatusCard
          icon={<Layers size={18} />}
          title={t("Order book")}
          tone={
            health?.book === undefined
              ? "unknown"
              : health.book.lastError
                ? "warn"
                : "good"
          }
          state={
            health?.book === undefined
              ? t("Not reported")
              : t("{count} open intents", { count: health.book.open ?? 0 })
          }
          rows={[
            [
              t("Last sweep"),
              health?.book?.lastSweepAt
                ? timeAgo(Date.now() / 1000 - health.book.lastSweepAt)
                : "—",
            ],
            [t("Deferred actions"), health?.deferred?.count ?? "—"],
            ...(health?.book?.lastError
              ? ([[t("Last error"), say(health.book.lastError)]] as [
                  string,
                  string,
                ][])
              : []),
          ]}
        />
        <StatusCard
          icon={<Network size={18} />}
          title={t("Chain RPC")}
          tone={rpcTone}
          state={
            rpc?.ok
              ? t("Block {block}", { block: String(rpc.block) })
              : rpc
                ? t("Unreachable")
                : t("Checking")
          }
          rows={[
            [t("Response"), rpc?.latencyMs ? `${rpc.latencyMs} ms` : "—"],
            [t("Latest block age"), ago(rpc?.ageSeconds)],
            [t("Network"), chainId === 1 ? "Ethereum" : "Sepolia"],
          ]}
        />
        <StatusCard
          icon={<Activity size={18} />}
          title={t("Relayed actions · 24 h")}
          tone={!health?.actions ? "unknown" : failures > 0 ? "warn" : "good"}
          state={
            !health?.actions
              ? t("Not reported")
              : actions.length
                ? failures > 0
                  ? t("{count} failed", { count: failures })
                  : t("No failures")
                : t("None yet")
          }
          rows={
            actions.length
              ? [
                  ...actions.map(
                    ([key, value]) =>
                      [
                        actionLabel(key),
                        typeof value === "number"
                          ? String(value)
                          : t("{ok} ok · {failed} failed", {
                              ok: value.ok ?? 0,
                              failed: value.failed ?? 0,
                            }),
                      ] as [string, string],
                  ),
                  ...(health?.actions?.lastFailureReason
                    ? ([
                        [
                          t("Last failure"),
                          say(health.actions.lastFailureReason),
                        ],
                      ] as [string, string][])
                    : []),
                ]
              : [[t("Operations"), health?.operations?.join(", ") ?? "—"]]
          }
        />
      </section>

      <section className="status-mirrors" aria-label={t("Mirrors and sites")}>
        <h3>{t("Mirrors and sites")}</h3>
        <p>
          {t(
            "Checked by the relayer server every minute. Browsers cannot reach Tor onion services directly.",
          )}
        </p>
        <ul>
          {[
            [
              "onion",
              t("Tor onion service"),
              <ShieldCheck size={16} key="i" />,
            ],
            [
              "ipfs-local",
              t("IPFS · SEAL gateway"),
              <Globe size={16} key="i" />,
            ],
            [
              "ipfs-public",
              t("IPFS · public gateway"),
              <Globe size={16} key="i" />,
            ],
            ["app", "app.sealpool.app", <Globe size={16} key="i" />],
            ["landing", "sealpool.app", <Globe size={16} key="i" />],
            ["docs", "docs.sealpool.app", <Globe size={16} key="i" />],
          ].map(([name, label, icon]) => {
            const check = checks?.find((entry) => entry.name === name);
            const tone = checkTone(name as string);
            return (
              <li key={name as string} className={`is-${tone}`}>
                <span className="status-dot" />
                {icon}
                <span className="status-mirror-name">{label}</span>
                <span className="status-mirror-detail">
                  {!check
                    ? t("Not reported yet")
                    : check.ok === null
                      ? t("Off")
                      : check.checkedAt == null
                        ? t("Checking…")
                        : check.ok
                          ? `${check.latencyMs ?? "—"} ms`
                          : check.detail == null
                            ? t("Down")
                            : say(check.detail)}
                </span>
              </li>
            );
          })}
        </ul>
        {(mirror?.onionAddress || mirror?.ipfsCid) && (
          <dl className="status-mirror-addresses">
            {mirror.onionAddress && (
              <div>
                <dt>{t("Onion address")}</dt>
                <dd>
                  <code>{mirror.onionAddress}</code>
                </dd>
              </div>
            )}
            {mirror.ipfsCid && (
              <div>
                <dt>{t("IPFS")}</dt>
                <dd>
                  <a
                    href={`https://${mirror.ipfsCid}.ipfs.dweb.link/`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <code>{mirror.ipfsCid}</code>
                  </a>
                </dd>
              </div>
            )}
          </dl>
        )}
      </section>
    </div>
  );
}

function StatusCard({
  icon,
  title,
  tone,
  state,
  rows,
}: {
  icon: React.ReactNode;
  title: string;
  tone: Tone;
  state: string;
  rows: [string, React.ReactNode][];
}) {
  return (
    <article className={`panel status-card is-${tone}`}>
      <header>
        <span className="status-card-icon" aria-hidden="true">
          {icon}
        </span>
        <h3>{title}</h3>
        <span className="status-state">
          <span className="status-dot" />
          {state}
        </span>
      </header>
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}
