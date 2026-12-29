import { useSyncExternalStore, type ReactNode } from "react";
import { WifiOff } from "lucide-react";
import { en, say, t } from "../../../shared/i18n/core";
import {
  usePhonePage,
  useSidebarLayout,
} from "../../../shared/use-phone-layout";
import { registerDock } from "../dock";
import { useDeployments } from "../deployment-context";
import { NetworkMenu } from "../NetworkMenu";
import { modalActivity } from "../modal-state";
import { FirstFrame } from "../platform/FirstFrame";
import { iPhoneApp } from "../platform/shell";
import { useMacApp } from "../platform/use-mac-app";
import type { Config } from "../types";
import { useOnlineStatus } from "../use-online-status";
import { AppFooter } from "./AppFooter";
import { AppSidebar } from "./AppSidebar";
import { AppToolbar } from "./AppToolbar";
import { BootScreen } from "./BootScreen";
import { MobileNavigation } from "./MobileNavigation";
import { PullToRefresh } from "./PullToRefresh";
import { SignupWave } from "./SignupWave";
import { ToolbarActions } from "./ToolbarActions";
import type { Page } from "./navigation";
import { useBottomBounce } from "./use-bottom-bounce";
import { useMacMenu } from "./use-mac-menu";
import {
  useShellNavigation,
  type AssetSelection,
  type DepositAction,
} from "./use-shell-navigation";
import { useSidebar } from "./use-sidebar";
import "./app-shell.css";
import "./desktop.css";

export function AppShell({
  config,
  page,
  asset,
  onNavigate,
  navigationLocked = false,
  onNavigateIntent,
  onDeposit,
  depositAction = "deposit",
  celebration = 0,
  incoming = 0,
  walletButton,
  notifications,
  sandbox = Boolean(config.preview),
  pages,
  held: bootHeld = false,
  faceIdPending = false,
  accountNotice,
  accountScreen,
  accountDock,
  onRefresh,
  onLock,
  children,
}: {
  config: Config;
  page: Page;
  asset?: AssetSelection;
  onNavigate: (page: Page) => void;
  /** An action is running that the page can't be left during: a click must not paint a page that won't open. */
  navigationLocked?: boolean;
  onNavigateIntent?: (page: Page) => void;
  /** Opens the funds panel (deposit, withdraw, send). */
  onDeposit?: () => void;
  /** The top navigation's main button: "Shield funds", or the account step that comes before it. */
  depositAction?: DepositAction;
  celebration?: number;
  incoming?: number;
  walletButton: ReactNode;
  /** Account reminders, as a bell beside Deposit. */
  notifications?: ReactNode;
  sandbox?: boolean;
  pages?: readonly Page[];
  /** Syncs the account again: a pull down on a phone's Overview (PullToRefresh). */
  onRefresh?: () => Promise<unknown>;
  onLock?: () => void;
  /** Under the boot screen ("Entering the private pool…"): laid out and loading, but not shown
   * yet, so its sections appear together (useBootHold). */
  held?: boolean;
  faceIdPending?: boolean;
  /** Lock replaces the wallet, including dialogs and navigation, on every page. */
  accountScreen?: "signup" | "locked";
  /** Keep the account steps mounted as the wallet opens or locks. */
  accountDock?: ReactNode;
  /** One reminder across pages, including panels that fill a narrow screen. */
  accountNotice?: ReactNode;
  children: ReactNode;
}) {
  const online = useOnlineStatus();
  const locked = accountScreen === "locked";
  const catalog = useDeployments()?.catalog;
  const chooseNetwork =
    accountScreen === "signup" &&
    catalog &&
    catalog.deployments.filter((entry) => !entry.preview).length > 1;
  const mac = useMacApp();
  const desktop = !usePhonePage();
  const wide = useSidebarLayout();
  const panelOpen = useSyncExternalStore(
    modalActivity.subscribe,
    () => Boolean(modalActivity.getSnapshot()),
    () => false,
  );
  const noticeInPanel = !wide && panelOpen;
  const { sidebar, collapsed, toggle } = useSidebar(desktop);
  // Resolve the host before showing a toolbar that would move into the sidebar.
  const held = bootHeld || faceIdPending || mac === undefined;
  const environment = sandbox ? !sidebar : config.chainId === 11155111;
  const nav = useShellNavigation({
    page,
    pages,
    asset,
    sidebar,
    incoming,
    environment,
    navigationLocked,
    onNavigate,
    onNavigateIntent,
    depositAction,
  });
  const { destination, navigating, items, navigate } = nav;
  useBottomBounce(!accountScreen && !held);
  useMacMenu({
    mac,
    nav,
    held,
    navigationLocked: navigationLocked || !!accountScreen,
    onLock,
    onRefresh,
  });
  // Inline order tickets own portals. They must receive fresh action state while
  // a review is open, including cancellation and confirmation/remount updates.
  return (
    <div
      data-platform={mac ? "macos" : undefined}
      data-layout={desktop ? "desktop" : undefined}
      data-sidebar={sidebar && collapsed ? "collapsed" : undefined}
      className={`app-shell ${sandbox ? "sandbox-shell" : ""}${held ? " app-shell-held" : ""}`}
    >
      <SignupWave active={!!accountScreen} />
      {faceIdPending ? (
        <div
          className="boot-screen boot-cover"
          role="status"
          aria-label={t("Waiting for Face ID or Touch ID…")}
        >
          <img src="/seal-brand-small.webp" width="90" height="90" alt="" />
        </div>
      ) : held ? (
        <BootScreen cover />
      ) : (
        <FirstFrame />
      )}
      {!accountScreen && (
        <a className="skip-link" href="#main-content">
          {t("Skip to content")}
        </a>
      )}

      {!accountScreen && sidebar && (
        <AppSidebar
          nav={nav}
          celebration={celebration}
          collapsed={collapsed}
          toggle={toggle}
        />
      )}
      <div className="main-column">
        {!accountScreen && (
          <AppToolbar
            nav={nav}
            config={config}
            asset={asset}
            celebration={celebration}
            notifications={notifications}
          >
            <ToolbarActions
              nav={nav}
              config={config}
              online={online}
              sandbox={sandbox}
              environment={environment}
              onDeposit={asset ? undefined : onDeposit}
              depositAction={depositAction}
              walletButton={walletButton}
              notifications={notifications}
            />
          </AppToolbar>
        )}
        {!accountScreen && !noticeInPanel && accountNotice}
        <div className={accountScreen ? "signup-layout" : "app-body"}>
          {chooseNetwork && (
            <div className="signup-network" data-theme="blue">
              <NetworkMenu config={config} />
            </div>
          )}
          {!accountScreen && page === "overview" && !asset && onRefresh && (
            <PullToRefresh onRefresh={onRefresh} />
          )}
          <main id="main-content" aria-busy={navigating}>
            {!locked && !online && (
              <div className="connection-notice" role="status">
                <WifiOff size={18} aria-hidden="true" />
                <div>
                  <strong>{t("You’re offline")}</strong>
                  <p>
                    {t(
                      "Previously loaded information may be out of date. Updates resume when you reconnect.",
                    )}
                  </p>
                </div>
              </div>
            )}
            {!locked && navigating && (
              <span className="visually-hidden" role="status">
                {say(OPENING[destination])}
              </span>
            )}
            {!locked && children}
            {accountDock}

            {!accountScreen && <AppFooter nav={nav} />}
          </main>
          <aside
            ref={registerDock}
            className={accountScreen ? "signup-dock" : "side-dock"}
            data-theme={accountScreen && iPhoneApp() ? "blue" : undefined}
            aria-label={t("Details")}
          >
            {!accountScreen && !wide && (
              <div className="panel-notice">
                {noticeInPanel && accountNotice}
              </div>
            )}
          </aside>
        </div>
      </div>
      {!accountScreen && (
        <MobileNavigation
          ready={!held}
          page={destination}
          items={items}
          incoming={incoming}
          locked={navigationLocked}
          navigate={navigate}
          onNavigateIntent={onNavigateIntent}
        />
      )}
    </div>
  );
}

/** Said to a screen reader while a page opens. */
const OPENING: Record<Page, string> = {
  overview: en("Opening overview…"),
  shield: en("Opening shield…"),
  swap: en("Opening swap…"),
  margin: en("Opening margin…"),
  leverage: en("Opening looped yield…"),
  notes: en("Opening shielded transfers…"),
  activity: en("Opening activity…"),
  pool: en("Opening pool…"),
  settings: en("Opening settings…"),
  gas: en("Opening gas…"),
  aml: en("Opening proof of funds…"),
  status: en("Opening status…"),
  relayers: en("Opening relayers…"),
};
