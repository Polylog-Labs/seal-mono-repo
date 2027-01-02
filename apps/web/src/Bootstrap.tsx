import {
  Component,
  lazy,
  startTransition,
  Suspense,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  loadDeploymentCatalog,
  loadSandboxCatalog,
  selectDeployment,
  selectAccountDeployment,
  discoverAccountRelayer,
} from "./config";
import { DeploymentContext, NetworkSwitchBusy } from "./deployment-context";
import { RELAYER_CHECK_MS } from "./relayer-availability";
import type { Config, DeploymentCatalog } from "./types";
import type { WalletLink } from "./wallet-connection";
import { forgetWallet } from "./wallet-cache";
import { initialAppPath, sandboxPathForChain } from "./network";
import { withCustomRpc } from "./rpc-preferences";
import { appShell } from "./platform/shell";
import { intentDirectory } from "./intent-directory";
import { withCustomRelayer } from "./relayer-preferences";
import { PendingContent } from "./components/PendingContent";
import { sealAppConfig } from "./seal-config";
import { FirstFrame } from "./platform/FirstFrame";
import { BootScreen } from "./components/BootScreen";
import { RelayerStatusProvider } from "./components/RelayerStatus";
import { GasLevelConfig } from "./gas-level-config";
import { readActionIntent } from "../../shared/action-intent";
import { en, say, t } from "../../shared/i18n/core";
const loadAccount = () =>
  import("./PositionApp").then((module) => ({ default: module.PositionApp }));
const PositionApp = lazy(loadAccount);
import { UnsupportedBrowserAlert } from "./components/SafariNotice";
const loadPreview = () => import("./preview/PreviewApp");
const PreviewApp = lazy(loadPreview);
const OverviewHome = lazy(() => import("./OverviewHome"));
const sandboxPath = () => /^\/sandbox\/?$/.test(location.pathname);
export function LoadingApp() {
  return (
    <PendingContent label={t("Loading SEAL…")}>
      <BootScreen />
    </PendingContent>
  );
}
class AppBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div className="boot-screen">
        <FirstFrame />
        <strong>{t("Let’s try that again.")}</strong>
        <p>
          {t(
            "The app couldn’t finish loading. Your saved account data stays on this device.",
          )}
        </p>
        <button className="button primary" onClick={() => location.reload()}>
          {t("Reload SEAL")}
        </button>
      </div>
    ) : (
      this.props.children
    );
  }
}
/**
 * Reads the relayer's identity and submission key, and keeps asking while it doesn't answer (a
 * relayer that is restarting, say), after 5, 10, 20 … up to 60 seconds, for as long as `current`
 * holds. Without the key no sponsored deposit can be encrypted to the relayer.
 */
export async function keepDiscovering(
  chosen: Config,
  current: () => boolean,
  found: (ready: Config) => void,
  discover: typeof discoverAccountRelayer = discoverAccountRelayer,
  pause: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
) {
  const wanted =
    chosen.relayerTransport === "private-queue" &&
    chosen.relayerDiscoverKey &&
    !chosen.relayerSubmissionKey;
  for (let wait = 5_000; ; wait = Math.min(wait * 2, 60_000)) {
    // The wallet is already open. Give discovery as long as the status check, or a
    // slow but healthy service can answer while the wallet still has no key for it.
    const ready = await discover(
      chosen,
      new AbortController().signal,
      fetch,
      RELAYER_CHECK_MS,
    ).catch(() => undefined);
    if (!current()) return;
    if (ready) found(ready);
    if (!wanted || ready?.relayerSubmissionKey) return;
    await pause(wait);
    if (!current()) return;
  }
}

export function Bootstrap() {
  const [sandbox, setSandbox] = useState(false);
  const [initialWallet, setInitialWallet] = useState<WalletLink>();
  const [config, setConfig] = useState<Config>();
  /** The deployment as the app reads it on the hash-based pool (`sealAppConfig`). */
  const appConfig = useMemo(() => config && sealAppConfig(config), [config]);
  const [catalog, setCatalog] = useState<DeploymentCatalog>();
  const accountCatalog = useRef<DeploymentCatalog | undefined>(undefined);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const disconnect = useRef<(() => Promise<void>) | undefined>(undefined);
  const canLeave = useRef<(() => boolean) | undefined>(undefined);
  const guardSwitch = useCallback((check: () => boolean) => {
    canLeave.current = check;
    return () => {
      if (canLeave.current === check) canLeave.current = undefined;
    };
  }, []);
  const transition = useRef(0);
  const beforeSandbox = useCallback((handler: () => Promise<void>) => {
    disconnect.current = handler;
    return () => {
      if (disconnect.current === handler) disconnect.current = undefined;
    };
  }, []);
  const navigate = useCallback(
    async (
      next: Config,
      {
        push = true,
        wallet,
        page,
      }: {
        push?: boolean;
        wallet?: WalletLink;
        page?: "pool-activity";
      } = {},
    ) => {
      if (canLeave.current && !canLeave.current()) {
        if (push) throw new NetworkSwitchBusy();
        // A browser history traversal already changed the address. Keep the
        // account mounted and its network explicit while it finishes saving.
        if (config)
          history.pushState(
            null,
            "",
            "/?deployment=" + encodeURIComponent(config.deploymentId),
          );
        return;
      }
      const epoch = ++transition.current;
      const demo = Boolean(next.preview);
      if (demo) {
        // Clear app authorization before any demo balance can be displayed.
        forgetWallet();
        await disconnect.current?.();
        if (epoch !== transition.current) return;
        forgetWallet();
        void loadPreview().catch(() => {});
      } else {
        try {
          localStorage.setItem("seal:selected-deployment", next.deploymentId);
        } catch {
          /* Optional preference; the URL also preserves selection. */
        }
      }
      if (push) {
        // Back to "/" must restore this entry, even after the user's saved
        // preference changes. Never copy a payment or draft to another chain.
        if (!sandbox && config && !config.preview)
          history.replaceState(
            { ...history.state, sealDeployment: config.deploymentId },
            "",
          );
        const search = new URLSearchParams({ deployment: next.deploymentId });
        if (page) search.set("page", page);
        history.pushState(
          null,
          "",
          demo ? sandboxPathForChain(1) : "/?" + search,
        );
      }
      setInitialWallet(demo ? undefined : wallet);
      setSandbox(demo);
      // A custom relayer never inherits the default relayer's pinned key.
      const chosen = demo ? next : withCustomRelayer(next);
      setConfig(withCustomRpc(chosen));
      setError("");
      if (!demo) {
        // Navigation and wallet access do not wait for this optional service.
        // A later network choice must never receive an earlier discovery result.
        void keepDiscovering(
          chosen,
          () => epoch === transition.current,
          (ready) => setConfig(withCustomRpc(ready)),
        );
      }
    },
    [sandbox, config],
  );
  useEffect(() => {
    const path = initialAppPath(
      location.pathname,
      location.search,
      location.hash,
    );
    if (path) history.replaceState(null, "", path);
    const demo = sandboxPath();
    const preparedAction = readActionIntent(location.hash);
    let preparedSandbox = false;
    if (demo) {
      forgetWallet();
      void loadPreview().catch(() => {});
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    let active = true;
    setError("");
    // Keep the first LoadingApp mounted while the selected app's import
    // suspends. A fresh Suspense fallback would restart its 300 ms delay.
    const openApp = (next: Config) => startTransition(() => setConfig(next));
    const sandboxCatalog = loadSandboxCatalog(controller.signal);
    void Promise.all([
      // Catalog metadata is local. Discover only the real deployment the user
      // opens; merely visiting the sandbox must not contact real relayers.
      loadDeploymentCatalog(controller.signal)
        // A missing or outdated account catalog must not block the sandbox.
        .catch((failure: unknown) => {
          if (!demo) throw failure;
          return sandboxCatalog;
        })
        .then(async (accounts) => {
          if (!demo && active) {
            const selected = selectAccountDeployment(accounts, location.search);
            if (selected.preview && preparedAction) {
              // A preview-only release can fill this draft in the labeled sandbox.
              preparedSandbox = true;
              void loadPreview().catch(() => {});
              return accounts;
            }
            // Fetch code while the secondary catalog is still loading.
            void (
              selected.preview ? import("./OverviewHome") : loadAccount()
            ).catch(() => {});
            const chosen = withCustomRelayer(selected);
            // Keep the picker available even if the remembered network's
            // relayer is down. As on Apple, discover the key in the background.
            // An existing key still requires the normal identity check first.
            const ready =
              (appShell || accounts.deployments.length > 1) &&
              !chosen.relayerSubmissionKey
                ? chosen
                : await discoverAccountRelayer(chosen, controller.signal);
            if (!active) return accounts;
            accountCatalog.current = accounts;
            setCatalog(accounts);
            setSandbox(false);
            openApp(withCustomRpc(ready));
            // Opened while the relayer was down or restarting: keep asking for its key, so its
            // sponsored deposits and relayed actions turn on once it answers.
            if (!selected.preview && !ready.relayerSubmissionKey) {
              const epoch = transition.current;
              void keepDiscovering(
                chosen,
                () => active && epoch === transition.current,
                (next) => openApp(withCustomRpc(next)),
              );
            }
            if (!selected.preview) {
              try {
                localStorage.setItem(
                  "seal:selected-deployment",
                  selected.deploymentId,
                );
              } catch {
                /* Optional preference. */
              }
            }
          }
          return accounts;
        }),
      sandboxCatalog.catch((failure: unknown) => {
        if (demo) throw failure;
        return null; // An optional sandbox outage must not block the real account.
      }),
    ])
      .then(([accounts, demos]) => {
        if (!active) return;
        accountCatalog.current = accounts;
        const merged = new Map(
          accounts.deployments
            .filter((entry) => !entry.preview || entry.chainId === 1)
            .map((entry) => [entry.deploymentId, entry]),
        );
        for (const entry of demos?.deployments || [])
          merged.set(entry.deploymentId, entry);
        setCatalog({ ...accounts, deployments: [...merged.values()] });
        if (demo || preparedSandbox) {
          if (!demos) throw new Error("Sandbox settings could not be loaded.");
          if (preparedSandbox) {
            forgetWallet();
            history.replaceState(
              null,
              "",
              sandboxPathForChain(1) + location.hash,
            );
          }
          setSandbox(true);
          openApp(selectDeployment(demos));
        }
      })
      .catch((failure: unknown) => {
        if (active)
          setError(
            failure instanceof Error &&
              /network is not available|deployment is no longer/.test(
                failure.message,
              )
              ? failure.message
              : en(
                  "SEAL couldn’t load its network settings. Check your connection and try again.",
                ),
          );
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      active = false;
      controller.abort();
      clearTimeout(timeout);
    };
  }, [attempt]);
  useEffect(() => {
    if (!catalog) return;
    const restoreRoute = () => {
      try {
        const path = initialAppPath(
          location.pathname,
          location.search,
          location.hash,
        );
        if (path) history.replaceState(null, "", path);
        const next = sandboxPath()
          ? catalog.deployments.find(
              (entry) => entry.preview && entry.chainId === 1,
            )!
          : history.state?.sealDeployment
            ? selectDeployment(
                accountCatalog.current!,
                history.state.sealDeployment,
              )
            : selectAccountDeployment(accountCatalog.current!, location.search);
        if (
          next.deploymentId !== config?.deploymentId ||
          Boolean(next.preview) !== sandbox
        )
          void navigate(next, { push: false }).catch(() =>
            setError(en("Couldn’t switch networks. Try again.")),
          );
      } catch (failure) {
        setError(
          failure instanceof Error
            ? failure.message
            : en("Couldn’t restore the selected network."),
        );
      }
    };
    window.addEventListener("popstate", restoreRoute);
    return () => window.removeEventListener("popstate", restoreRoute);
  }, [catalog, config, sandbox, navigate]);
  useEffect(() => {
    if (config && !sandbox && !config.preview) void intentDirectory(config);
  }, [config, sandbox]);
  if (error)
    return (
      <div className="boot-screen">
        <FirstFrame />
        <strong>{t("Connection interrupted")}</strong>
        <p role="alert">{say(error)}</p>
        <button
          className="button primary"
          onClick={() => setAttempt(attempt + 1)}
        >
          {t("Try again")}
        </button>
      </div>
    );
  return (
    <AppBoundary>
      <UnsupportedBrowserAlert />
      <DeploymentContext.Provider
        value={
          catalog
            ? {
                catalog,
                beforeSandbox,
                guardSwitch,
                select: async (id, page) => {
                  const next = selectDeployment(catalog, id);
                  if (
                    next.deploymentId === config?.deploymentId &&
                    Boolean(next.preview) === sandbox
                  )
                    return;
                  await navigate(next, { page });
                },
              }
            : null
        }
      >
        <Suspense fallback={<LoadingApp />}>
          {config ? (
            sandbox ? (
              <PreviewApp
                key={config.deploymentId}
                config={config}
                onConnected={(wallet) => {
                  const next = selectAccountDeployment(
                    accountCatalog.current!,
                    "",
                  );
                  // A provider connection always leaves demo mode before the real account renders.
                  if (next.preview) {
                    setInitialWallet(wallet);
                    setSandbox(false);
                    setConfig(next);
                    history.pushState(null, "", "/");
                  } else void navigate(next, { wallet });
                }}
              />
            ) : config.preview ? (
              <OverviewHome
                key={config.deploymentId}
                config={config}
                initialWallet={initialWallet}
              />
            ) : config.sealPool ? (
              <RelayerStatusProvider
                key={config.deploymentId}
                url={config.relayerUrl}
                chainId={config.chainId}
                pool={config.sealPool.pool}
                submissionKey={config.relayerSubmissionKey}
                config={appConfig!}
              >
                <GasLevelConfig.Provider value={appConfig!}>
                  <PositionApp
                    config={appConfig!}
                    initialWallet={initialWallet}
                  />
                </GasLevelConfig.Provider>
              </RelayerStatusProvider>
            ) : (
              <div className="boot-screen">
                <FirstFrame />
                <strong>{t("Deployment not supported")}</strong>
                <p role="alert">
                  {t(
                    "This deployment uses the first pool generation, which this app no longer opens. Choose a current network to continue.",
                  )}
                </p>
              </div>
            )
          ) : (
            <LoadingApp />
          )}
        </Suspense>
      </DeploymentContext.Provider>
    </AppBoundary>
  );
}
