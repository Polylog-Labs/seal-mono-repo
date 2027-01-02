import { popupType } from "../../shared/apple-webkit";
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  ArrowRight,
  Check,
  ChevronDown,
  FlaskConical,
  Globe,
} from "lucide-react";
import { networkName, sandboxPathForChain } from "./network";
import type { Config } from "./types";
import { NetworkSwitchBusy, useDeployments } from "./deployment-context";
import { switchBusyMessage } from "./saved-accounts";
import { mockSepoliaDeployment } from "./config";
import { appShell } from "./platform/shell";
import { Modal } from "./components/Modal";
import { useMobileLayout, usePhonePage } from "../../shared/use-phone-layout";
import { en, say, t } from "../../shared/i18n/core";

export function NetworkLogo({ chainId }: { chainId: number }) {
  if (chainId === 8453 || chainId === 84532)
    return (
      <svg className="network-logo" viewBox="0 0 32 32" aria-hidden="true">
        <circle cx="16" cy="16" r="16" fill="#0052ff" />
        <path d="M7 16h18" stroke="white" strokeWidth="4" />
      </svg>
    );
  if ([1, 31337, 11155111].includes(chainId))
    return (
      <svg className="network-logo" viewBox="0 0 32 32" aria-hidden="true">
        <circle
          cx="16"
          cy="16"
          r="16"
          fill={chainId === 11155111 ? "#9848c8" : "#637cea"}
        />
        <path d="m16 4-7 12 7 4 7-4Z" fill="#fff" />
        <path d="m16 4 7 12-7 4Z" fill="#c4ceff" />
        <path d="m9 18 7 10 7-10-7 4Z" fill="#fff" />
        <path d="m16 22 7-4-7 10Z" fill="#c4ceff" />
      </svg>
    );
  return <Globe className="network-logo" aria-hidden="true" />;
}

export function NetworkMenu({
  config,
  onBack,
}: {
  config: Config | null;
  onBack?: () => void;
}) {
  const phone = usePhonePage();
  const deployments = useDeployments();
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [failure, setFailure] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  function moveFocus(event: ReactKeyboardEvent<HTMLButtonElement>) {
    const options = Array.from(
      menu.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled)',
      ) ?? [],
    );
    if (!options.length) return;
    let index = options.indexOf(event.currentTarget);
    if (event.key === "Home") index = 0;
    else if (event.key === "End") index = options.length - 1;
    else if (event.key === "ArrowDown") ++index;
    else if (event.key === "ArrowUp") --index;
    else return;
    event.preventDefault();
    options[(index + options.length) % options.length].focus();
  }
  useEffect(() => {
    if (!open) return;
    selected.current?.focus({ preventScroll: true });
    // On phones the surrounding dialog handles dismissal and restores focus.
    if (phone) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open, phone]);
  const available =
    deployments?.catalog.deployments ?? (config ? [config] : []);
  const sepolia = mockSepoliaDeployment(available);
  const configured = available.filter(
    (entry) =>
      (!entry.preview || entry.chainId === 1) &&
      (!sepolia ||
        entry.local ||
        entry.chainId !== 11155111 ||
        entry.deploymentId === sepolia.deploymentId),
  );
  // The installed app also runs on a localhost origin. Its bundled networks
  // and the mobile site's configured networks are the only usable choices.
  const mobile = useMobileLayout();
  const desktopSite = !mobile && !appShell;
  const onLocalhost =
    desktopSite &&
    ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const networks = [
    ...(onLocalhost &&
    import.meta.env.VITE_CONFIG_URL !== "/networks-config.json" &&
    !configured.some((entry) => entry.local && entry.fork)
      ? [
          {
            id: 31337,
            deploymentId: undefined,
            name: t("Devnet fork"),
            testnet: true,
            href: "http://127.0.0.1:5178/",
            description: t("L1 Aave fork · Local funds"),
          },
        ]
      : []),
    ...configured.map((entry) => ({
      id: entry.fork?.chainId ?? entry.chainId,
      deploymentId: entry.deploymentId,
      sandbox: entry.preview,
      name:
        entry.local && entry.fork ? t("Devnet fork") : say(networkName(entry)),
      testnet: Boolean(
        entry.local || [11155111, 84532].includes(entry.chainId),
      ),
      href: undefined as string | undefined,
      description: entry.preview
        ? phone
          ? t("Demo funds only.")
          : t("Sandbox · Demo funds")
        : entry.fork
          ? t("{network} fork · Real Aave · Local funds", {
              network: entry.fork.chainId === 8453 ? "Base" : "Ethereum",
            })
          : entry.local
            ? t("Local development")
            : [11155111, 84532].includes(entry.chainId)
              ? t("Testnet · Test funds")
              : entry.chainId === 1
                ? t("Layer 1")
                : t("Layer 2"),
    })),
    ...[
      {
        id: 1,
        name: t("Sandbox"),
        testnet: false,
        description: t("Sandbox · Demo funds"),
        href: sandboxPathForChain(1),
      },
      {
        id: 8453,
        name: "Base",
        testnet: false,
        description: t("Coming soon"),
        href: undefined,
      },
      {
        id: 11155111,
        name: "Sepolia",
        testnet: true,
        description: t("Not available in this deployment"),
        href: undefined,
      },
    ]
      .filter(
        (network) =>
          desktopSite &&
          !configured.some(
            (entry) => !entry.local && entry.chainId === network.id,
          ),
      )
      .map((entry) => ({ ...entry, deploymentId: undefined })),
  ].sort((a, b) => {
    const rank = (network: {
      id: number;
      testnet: boolean;
      sandbox?: boolean;
    }) =>
      network.sandbox
        ? 2
        : network.testnet
          ? 100
          : network.id === 1
            ? 0
            : network.id === 8453
              ? 1
              : 2;
    return rank(a) - rank(b);
  });
  function back() {
    setOpen(false);
    if (phone) onBack?.();
    else trigger.current?.focus();
  }
  const options = open && (
    <div
      ref={menu}
      id="network-menu"
      className={phone ? "network-page-options" : "network-menu"}
      role="menu"
      aria-label={t("Networks")}
    >
      {!phone && <div className="network-menu-heading">{t("Networks")}</div>}
      {networks.map((network, index) => {
        const current = Boolean(
          network.deploymentId && network.deploymentId === config?.deploymentId,
        );
        return (
          <Fragment key={network.deploymentId ?? network.id}>
            {!phone && network.testnet && !networks[index - 1]?.testnet && (
              <div
                className="network-menu-heading network-testnet-heading"
                role="separator"
                aria-label={t("Testnet")}
              >
                {t("Testnet")}
              </div>
            )}
            <button
              ref={current ? selected : undefined}
              role="menuitemradio"
              aria-checked={current}
              disabled={
                switching ||
                (!network.href &&
                  !current &&
                  (!network.deploymentId || !deployments))
              }
              className={`network-option ${current ? "selected" : ""}`}
              onClick={() => {
                if (current) return back();
                if (network.href) {
                  setOpen(false);
                  location.assign(network.href);
                  return;
                }
                if (network.deploymentId && deployments) {
                  setSwitching(true);
                  setFailure("");
                  void deployments
                    .select(network.deploymentId)
                    .then(() => setOpen(false))
                    .catch((error) =>
                      setFailure(
                        error instanceof NetworkSwitchBusy
                          ? switchBusyMessage()
                          : en("Couldn’t switch networks. Try again."),
                      ),
                    )
                    .finally(() => setSwitching(false));
                }
              }}
              onKeyDown={moveFocus}
            >
              {"sandbox" in network && network.sandbox ? (
                <FlaskConical
                  className="network-logo network-page-sandbox"
                  aria-hidden="true"
                />
              ) : (
                <NetworkLogo chainId={network.id} />
              )}
              <span className="network-option-name">
                <strong>{network.name}</strong>
                <small>{network.description}</small>
              </span>
              {network.href ? (
                <ArrowRight size={17} aria-hidden="true" />
              ) : current ? (
                <Check size={17} />
              ) : (
                !network.deploymentId && (
                  <span className="network-planned">{t("Unavailable")}</span>
                )
              )}
            </button>
          </Fragment>
        );
      })}
      {failure && <p role="alert">{say(failure)}</p>}
    </div>
  );
  return (
    <div
      className="network-picker"
      ref={root}
      onBlur={(event) => {
        // Safari does not focus a pointer-clicked button: its blur target can
        // be null before that button's click. Outside pointerdown still closes
        // the menu; close here only for a known keyboard focus destination.
        if (
          !phone &&
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget as Node)
        )
          setOpen(false);
      }}
    >
      <button
        ref={trigger}
        className="tag network-tag"
        aria-label={
          config?.local
            ? t("Network: {network} · Local", {
                network: config.fork
                  ? t("Devnet fork")
                  : say(networkName(config)),
              })
            : t("Network: {network}", { network: say(networkName(config)) })
        }
        aria-haspopup={popupType(phone ? "dialog" : "menu")}
        aria-expanded={open}
        aria-controls={open ? "network-menu" : undefined}
        disabled={!config || switching}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setFailure("");
          setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {/* On a phone the sandbox shows as a flask in place of the chain's logo: the page
            carries no demo banner there (mobile-fit.css). */}
        {config?.preview && (
          <FlaskConical
            className="network-logo network-logo-sandbox"
            aria-hidden="true"
          />
        )}
        <NetworkLogo chainId={config?.fork?.chainId ?? config?.chainId ?? 1} />
        <span className="network-name">
          {config?.local && config.fork
            ? t("Devnet fork")
            : say(networkName(config))}
        </span>
        {config?.local && (
          <small className="network-environment">{t("Testnet")}</small>
        )}
        <ChevronDown
          size={14}
          className={open ? "network-chevron open" : "network-chevron"}
        />
      </button>
      {open && phone ? (
        <Modal title={t("Network")} compact locked={switching} close={back}>
          {options}
        </Modal>
      ) : (
        options
      )}
    </div>
  );
}
