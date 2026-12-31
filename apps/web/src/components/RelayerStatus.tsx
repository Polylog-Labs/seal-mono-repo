import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import {
  RELAYER_CHECK_MS,
  poolTip,
  relayerOffers,
  relayerStatus,
  type PoolTip,
  type RelayerStatus as Status,
} from "../relayer-availability";
import { healthyRelayers } from "../relayer-pool";
import type { Config } from "../types";
import { t } from "../../../shared/i18n/core";

export const RelayerAvailabilityContext = createContext<{
  status: Status;
  tip?: PoolTip;
  operations?: string[];
  orderMatching?: boolean;
  /** From /relay/info: whether the relayer pays for private cancellations.
   * Undefined when the relayer does not say. */
  sponsorsCancellations?: boolean;
  /** From /relay/info: the relayer accepts a transfer's payment envelopes
   * with the submission and delivers them itself. */
  transferEnvelopes?: boolean;
  /** A relayer is set for this deployment: without one, Offline is no news. */
  configured?: boolean;
  /** Checks the relayer again now. */
  retry?: () => void;
}>({ status: "Offline" });

/** Whether the relayer answered its last check, and a way to check again now. */
export function useRelayerConnection() {
  const {
    status,
    tip,
    configured = false,
    retry,
  } = useContext(RelayerAvailabilityContext);
  return { status, tip, configured, retry };
}

/** Don't decide the gas payer until both the initial key and the service check have arrived. */
export function useCheckingDepositSponsorship(config: Config) {
  const { status, configured } = useRelayerConnection();
  const waiting = Boolean(
    configured &&
      config.sealPool?.depositAdapter &&
      (config.relayerSubmissionKey || config.relayerDiscoverKey) &&
      (status === "Checking" ||
        (!config.relayerSubmissionKey && status === "Reload needed")),
  );
  // Key discovery retries in the background. A missing key mustn't lock out wallet deposits.
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    setExpired(false);
    if (!waiting) return;
    const timer = setTimeout(() => setExpired(true), RELAYER_CHECK_MS);
    return () => clearTimeout(timer);
  }, [waiting, config.deploymentId, config.relayerUrl]);
  return waiting && !expired;
}

/** What the reachable relayer offers beyond its operations list. */
export function useRelayerOffers() {
  const { status, sponsorsCancellations, transferEnvelopes } = useContext(
    RelayerAvailabilityContext,
  );
  return status === "Reachable"
    ? { sponsorsCancellations, transferEnvelopes }
    : {};
}

export function useRelayerAvailability(operation: string, configured: boolean) {
  const { status, operations, orderMatching } = useContext(
    RelayerAvailabilityContext,
  );
  return (
    configured &&
    status === "Reachable" &&
    (!operations || operations.includes(operation)) &&
    (operation !== "order" || orderMatching === true)
  );
}

export function RelayerStatusProvider({
  url,
  chainId,
  pool,
  submissionKey,
  config,
  children,
}: {
  url?: string;
  chainId: number;
  pool: string;
  submissionKey?: string;
  /** With the deployment, the other relayers in its list stand in while `url` is down. */
  config?: Config;
  children: ReactNode;
}) {
  const [status, setStatus] = useState<Status>("Checking");
  const [tip, setTip] = useState<PoolTip>();
  const [attempt, setAttempt] = useState(0);
  const [operations, setOperations] = useState<string[]>();
  const [orderMatching, setOrderMatching] = useState(false);
  const [offers, setOffers] = useState<{
    sponsorsCancellations?: boolean;
    transferEnvelopes?: boolean;
  }>({});
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setStatus("Checking");
    setTip(undefined);
    setOperations(undefined);
    setOrderMatching(false);
    setOffers({});
    async function check() {
      let next: Status = "Offline";
      let latest: PoolTip | undefined;
      try {
        if (url) {
          const response = await fetch(`${url.replace(/\/$/, "")}/relay/info`, {
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(RELAYER_CHECK_MS),
            ]),
          });
          if (response.ok) {
            const info = await response.json();
            next = relayerStatus(info, { chainId, pool, submissionKey });
            if (next === "Reachable" && !controller.signal.aborted) {
              latest = poolTip(info.history?.tip);
              setOperations(
                Array.isArray(info.operations) &&
                  info.stack === "hash-based" &&
                  info.mode !== "simulate" &&
                  config?.sealPool?.depositAdapter
                  ? [...new Set<string>([...info.operations, "deposit"])]
                  : info.operations,
              );
              setOrderMatching(info.orderMatching === true);
              setOffers(relayerOffers(info));
            }
          }
        }
      } catch {
        /* A failed health check is displayed as offline. */
      }
      if (next !== "Reachable" && config && !controller.signal.aborted) {
        // The main relayer is down or changed its key: any other healthy relayer will do.
        const primary = url ? new URL(url).origin : undefined;
        const others = (await healthyRelayers(config).catch(() => [])).filter(
          (relayer) => relayer.url !== primary,
        );
        if (others.length && !controller.signal.aborted) {
          next = "Reachable";
          setOperations([
            ...new Set(others.flatMap((relayer) => relayer.operations)),
          ]);
          setOffers({
            sponsorsCancellations: false,
            transferEnvelopes: false,
          });
        }
      }
      if (!controller.signal.aborted) {
        setStatus(next);
        setTip(latest);
        timer = setTimeout(check, latest && !document.hidden ? 15_000 : 30_000);
      }
    }
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, chainId, pool, submissionKey, config, attempt]);
  return (
    <RelayerAvailabilityContext.Provider
      value={{
        status,
        tip,
        operations,
        orderMatching,
        ...offers,
        configured: Boolean(url),
        retry: () => setAttempt((count) => count + 1),
      }}
    >
      {children}
    </RelayerAvailabilityContext.Provider>
  );
}

export function RelayerStatus({ badge = false }: { badge?: boolean }) {
  const { status } = useContext(RelayerAvailabilityContext);
  const label = {
    Checking: t("Checking"),
    Reachable: t("Reachable"),
    Offline: t("Offline"),
    "Reload needed": t("Reload needed"),
  }[status];
  return (
    <small
      role="status"
      className={badge ? "tag" : undefined}
      title={
        status === "Reload needed"
          ? t(
              "The service is available. Finish any pending action, then reload to verify its current encryption key.",
            )
          : t(
              "API availability. Quotes determine fees and execution eligibility.",
            )
      }
      style={{
        color: status === "Reachable" ? "var(--status-good)" : undefined,
      }}
    >
      {badge ? label : `· ${label}`}
    </small>
  );
}
