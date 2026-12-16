import { PHONE_QUERY, usePhonePage } from "../../../shared/use-phone-layout";
import {
  startTransition,
  useOptimistic,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowUpRight,
  ChevronLeft,
  LockKeyhole,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  ShieldCheck,
  WifiOff,
} from "lucide-react";
import { NetworkMenu } from "../NetworkMenu";
import { SealMascot } from "../SealMascot";
import { navigation, type Page } from "./navigation";
import { MobileNavigation } from "./MobileNavigation";
import { PullToRefresh } from "./PullToRefresh";
import { LanguageMenu } from "./LanguageMenu";
import { NavMenu } from "./NavMenu";
import { fitNav, fullNav, sameFit, type NavFit } from "./nav-fit";
import type { Config } from "../types";
import { useOnlineStatus } from "../use-online-status";
import { registerDock } from "../dock";
import { SidebarDocs } from "./SidebarDocs";
import { GitHubLink } from "./GitHubLink";
import { DOCS } from "./DocumentationLink";
import { appShell } from "../platform/shell";
import { XMark, X_URL } from "./XLink";
import { AccountAvatar } from "./account/AccountAvatar";
import { selectedAccount } from "../account-access";
import { useUnlockTarget } from "../saved-accounts";
import { backFromPanel } from "../modal-state";
import { FirstFrame } from "../platform/FirstFrame";
import { BootScreen } from "./BootScreen";
import { useMacApp } from "../platform/use-mac-app";
import type { MacAction } from "../platform/mac-menu";
import { currentLocale, en, plural, say, t } from "../../../shared/i18n/core";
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
  onRefresh,
  onLock,
  children,
}: {
  config: Config;
  page: Page;
  asset?: { symbol: string; back: () => void };
  onNavigate: (page: Page) => void;
  /** An action is running that the page can't be left during: a click must not paint a page that won't open. */
  navigationLocked?: boolean;
  onNavigateIntent?: (page: Page) => void;
  /** Opens the funds panel (deposit, withdraw, send). */
  onDeposit?: () => void;
  /** The top navigation's main button: "Deposit", or the account step that comes before it. */
  depositAction?: "deposit" | "unlock" | "create";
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
  children: ReactNode;
}) {
  // Paint the destination immediately, independently of the account/page render.
  // React discards superseded transitions when another navigation is requested.
  const [destination, setDestination] = useOptimistic(page);
  const navigating = destination !== page;
  const heading = useRef<HTMLHeadingElement>(null);
  const online = useOnlineStatus();
  // "Unlock" shows the picture of the account it opens: the one this network opened last.
  const lastOpened = selectedAccount(config);
  const unlockTarget = useUnlockTarget(
    lastOpened?.kind === "private" ? lastOpened.address : undefined,
  );
  const unlocks = depositAction === "unlock" ? unlockTarget : undefined;
  const depositLabel =
    depositAction === "unlock"
      ? t("Unlock")
      : depositAction === "create"
        ? t("Create account")
        : t("Deposit");
  const scrollPositions = useRef(new Map<Page, number>());
  const activePage = useRef(page);
  const restoringScroll = useRef(false);
  // A restricted deployment may expose just the primary pages.
  const items = pages
    ? navigation.filter((item) => pages.includes(item.page))
    : navigation.filter((item) => !SECONDARY.includes(item.page));
  const title = (items.find((item) => item.page === destination) ??
    navigation.find((item) => item.page === destination))!.label;
  const settings = items.find((item) => item.page === "settings");
  const tabs = items.filter(
    (item) => item.page !== "settings" && !SECONDARY.includes(item.page),
  );
  /** "More ⌄": the bar's secondary pages, always there on wide screens. */
  const secondary = items.filter((item) => SECONDARY.includes(item.page));
  const mac = useMacApp();
  const { desktop, sidebar, collapsed, toggle } = useDesktopLayout();
  const sidebarAction = collapsed ? t("Expand sidebar") : t("Collapse sidebar");
  // Wait for the host before showing a toolbar that would move to the sidebar.
  const held = bootHeld || faceIdPending || mac === undefined;
  // With the desktop sidebar the network button is always visible and labels the demo.
  const environment = sandbox ? !sidebar : config.chainId === 11155111;
  const fit = useNavFit(
    tabs.map((item) => item.page).join(),
    incoming,
    environment,
    secondary.length > 0,
    sidebar,
  );
  const more =
    fit.mobile || sidebar
      ? []
      : [
          ...tabs.filter((item) => fit.value.folded.includes(item.page)),
          ...secondary,
        ];
  useEffect(() => {
    const remember = () => {
      if (!restoringScroll.current)
        scrollPositions.current.set(activePage.current, window.scrollY);
    };
    window.addEventListener("scroll", remember, { passive: true });
    return () => window.removeEventListener("scroll", remember);
  }, []);
  useLayoutEffect(() => {
    if (navigating) return;
    if (activePage.current === page && !restoringScroll.current) return;
    activePage.current = page;
    restoringScroll.current = true;
    // Restore before paint, so the new page never appears at the old page's
    // scroll offset for a frame before jumping into place.
    window.scrollTo({
      top: scrollPositions.current.get(page) ?? 0,
      behavior: "instant",
    });
    heading.current?.focus({ preventScroll: true });
    restoringScroll.current = false;
  }, [page, navigating]);
  // The setup or unlock button may be below the fold on a small phone.
  // Once it succeeds show the newly opened account from its balance.
  const previousAction = useRef(depositAction);
  useLayoutEffect(() => {
    const opened =
      previousAction.current !== "deposit" && depositAction === "deposit";
    previousAction.current = depositAction;
    if (opened && fit.mobile && page === "overview")
      window.scrollTo({ top: 0, behavior: "instant" });
  }, [depositAction, fit.mobile, page]);

  function navigate(next: Page) {
    if (navigationLocked) return;
    if (next === destination) {
      if (asset && next === "overview") return asset.back();
      if (fit.mobile && !navigating)
        window.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    onNavigateIntent?.(next);
    if (!navigating) scrollPositions.current.set(page, window.scrollY);
    // The temporary loading pane may shorten the document. Don't overwrite
    // the previous page's saved position with that automatic scroll adjustment.
    restoringScroll.current = true;
    startTransition(() => {
      setDestination(next);
      onNavigate(next);
    });
  }
  const menu = useRef<(action: MacAction) => void>(() => {});
  useLayoutEffect(() => {
    menu.current = (action) => {
      if (
        held ||
        navigationLocked ||
        document.querySelector('[aria-modal="true"], .dock-panel:not([hidden])')
      )
        return;
      if (action === "lock") onLock?.();
      else if (action === "refresh") void onRefresh?.();
      else if (items.some((item) => item.page === action)) navigate(action);
    };
    return () => {
      menu.current = () => {};
    };
  });
  const locale = currentLocale();
  const pageNames = items.map((item) => item.page).join();
  const canLock = !!onLock && !navigationLocked;
  const canRefresh = !!onRefresh && !navigationLocked;
  useEffect(() => {
    if (import.meta.env.VITE_SHELL !== "app" || !mac) return;
    let active = true;
    void import("../platform/mac-menu")
      .then((native) => {
        if (active)
          return native.macMenu(
            (action) => menu.current(action),
            canLock,
            canRefresh,
            items.map((item) => item.page),
          );
      })
      .catch(() => {
        // The sidebar and toolbar remain available when native menus aren't supported.
      });
    return () => {
      active = false;
    };
  }, [mac, locale, pageNames, canLock, canRefresh]);
  function itemButton(item: (typeof navigation)[number]) {
    return (
      <button
        key={item.page}
        aria-label={say(item.label)}
        title={sidebar ? say(item.label) : undefined}
        aria-describedby={
          item.page === "notes" && incoming > 0 ? "incoming-sidebar" : undefined
        }
        className={`nav-item ${destination === item.page ? "active" : ""}`}
        aria-current={destination === item.page ? "page" : undefined}
        onClick={() => navigate(item.page)}
        onPointerEnter={() => onNavigateIntent?.(item.page)}
        onFocus={() => onNavigateIntent?.(item.page)}
        onTouchStart={() => onNavigateIntent?.(item.page)}
      >
        <item.icon size={18} aria-hidden="true" />
        <span>{say("navLabel" in item ? item.navLabel : item.label)}</span>
        {item.page === "notes" && incoming > 0 && (
          <>
            <span className="nav-count" aria-hidden="true">
              {incoming}
            </span>
            <span className="visually-hidden" id="incoming-sidebar">
              {plural(
                incoming,
                "{count} incoming transfer",
                "{count} incoming transfers",
                { count: incoming },
              )}
            </span>
          </>
        )}
      </button>
    );
  }
  const brand = (
    <a
      className="brand"
      aria-label={t("SEAL home")}
      href="#"
      onClick={(event) => {
        event.preventDefault();
        navigate("overview");
      }}
    >
      <SealMascot celebration={celebration} />
      <span aria-hidden="true">
        {"seal"}
        <span className="brand-dot">.</span>
      </span>
    </a>
  );
  // Inline order tickets own portals. They must receive fresh action state while
  // a review is open, including cancellation and confirmation/remount updates.
  return (
    <div
      data-platform={mac ? "macos" : undefined}
      data-layout={desktop ? "desktop" : undefined}
      data-sidebar={sidebar && collapsed ? "collapsed" : undefined}
      className={`app-shell ${sandbox ? "sandbox-shell" : ""}${held ? " app-shell-held" : ""}`}
    >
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
      <a className="skip-link" href="#main-content">
        {t("Skip to content")}
      </a>
      {sidebar && (
        <nav className="mac-sidebar" aria-label={t("Main navigation")}>
          <header className="sidebar-header">{brand}</header>
          <div>{tabs.map(itemButton)}</div>
          {(secondary.length > 0 || !appShell) && (
            <div>
              {secondary.map(itemButton)}
              {!appShell && <SidebarDocs />}
            </div>
          )}
          <div className="mac-settings">
            {settings && itemButton(settings)}
            <button
              type="button"
              className="icon-button sidebar-toggle"
              aria-expanded={!collapsed}
              aria-label={sidebarAction}
              title={sidebarAction}
              onClick={toggle}
            >
              {collapsed ? (
                <PanelLeftOpen size={17} />
              ) : (
                <PanelLeftClose size={17} />
              )}
            </button>
          </div>
        </nav>
      )}
      <div className="main-column">
        <header
          className="topbar topnav"
          ref={fit.bar}
          data-section={
            asset
              ? "asset"
              : destination === "overview"
                ? undefined
                : destination
          }
        >
          {asset ? (
            <button
              className={
                sidebar ? "icon-button asset-back" : "brand asset-back"
              }
              type="button"
              aria-label={t("Back")}
              onClick={() => {
                if (!backFromPanel()) asset.back();
              }}
            >
              <ChevronLeft size={24} aria-hidden="true" />
            </button>
          ) : (
            !sidebar && brand
          )}
          {!sidebar && (
            <div className="topnav-links">
              <nav className="topnav-tabs" aria-label={t("Main navigation")}>
                {tabs
                  .filter((item) => !fit.value.folded.includes(item.page))
                  .map((item) => itemButton(item))}
              </nav>
              {(more.length > 0 || !fit.value.language) && (
                <NavMenu
                  labelled={!fit.mobile}
                  pages={more}
                  links={
                    fit.mobile || appShell
                      ? undefined
                      : [{ label: t("Docs"), href: DOCS }]
                  }
                  page={destination}
                  incoming={incoming}
                  navigate={navigate}
                  onNavigateIntent={onNavigateIntent}
                  tools={
                    fit.value.tools > 0 && settings
                      ? [
                          {
                            key: "settings",
                            label: say(settings.label),
                            icon: (
                              <settings.icon size={18} aria-hidden="true" />
                            ),
                            active: destination === "settings",
                            select: () => navigate("settings"),
                          },
                        ]
                      : undefined
                  }
                  footer={
                    !fit.value.language ? (
                      <>
                        {fit.value.tools > 1 && <NetworkMenu config={config} />}
                        <LanguageMenu row={fit.mobile} />
                        {fit.value.tools > 0 && notifications}
                      </>
                    ) : undefined
                  }
                />
              )}
            </div>
          )}
          {/* Natural link widths, so the bar knows what fits before showing it. */}
          <div className="topnav-measure" aria-hidden="true" ref={fit.measure}>
            {tabs.map((item) => (
              <span key={item.page} className="nav-item" data-page={item.page}>
                <span>
                  {say("navLabel" in item ? item.navLabel : item.label)}
                </span>
                {item.page === "notes" && incoming > 0 && (
                  <span className="nav-count">{incoming}</span>
                )}
              </span>
            ))}
          </div>
          <h1 ref={heading} tabIndex={-1} className="topnav-title">
            {asset?.symbol ?? say(title)}
          </h1>
          <div className="topbar-actions">
            {!online && (
              <span
                className="offline-pill"
                title={t(
                  "You’re offline. Previously loaded information may be out of date.",
                )}
              >
                <WifiOff size={15} aria-hidden="true" />
                <span className="visually-hidden">{t("You’re offline")}</span>
              </span>
            )}
            {environment && fit.value.pill && (
              <span className="environment-mode-pill" data-fold="pill">
                {sandbox ? t("Sandbox") : t("Testnet")}
              </span>
            )}
            {fit.value.tools < 2 && (
              <span className="topnav-fold" data-fold="network">
                <NetworkMenu config={config} />
              </span>
            )}
            {fit.value.tools < 1 && (
              <span className="topnav-fold" data-fold="tools">
                {settings && !sidebar && (
                  <button
                    className={`icon-button topnav-icon ${destination === "settings" ? "active" : ""}`}
                    aria-label={say(settings.label)}
                    aria-current={
                      destination === "settings" ? "page" : undefined
                    }
                    onClick={() => navigate("settings")}
                    onPointerEnter={() => onNavigateIntent?.("settings")}
                  >
                    <settings.icon size={19} aria-hidden="true" />
                  </button>
                )}
                {fit.value.language && <LanguageMenu />}
                {notifications}
              </span>
            )}
            {onDeposit &&
              !asset &&
              (!fit.mobile || depositAction !== "deposit") && (
                <button
                  type="button"
                  className="topnav-deposit"
                  aria-label={depositLabel}
                  aria-description={
                    unlocks && t("Unlock {account}", { account: unlocks.label })
                  }
                  title={
                    unlocks && t("Unlock {account}", { account: unlocks.label })
                  }
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true });
                    onDeposit();
                  }}
                >
                  {unlocks ? (
                    <AccountAvatar account={unlocks} size={22} lock />
                  ) : depositAction === "unlock" ? (
                    <LockKeyhole size={16} aria-hidden="true" />
                  ) : (
                    <Plus size={16} aria-hidden="true" />
                  )}
                  <span>{depositLabel}</span>
                </button>
              )}
            {walletButton}
          </div>
        </header>
        <div className="app-body">
          {page === "overview" && !asset && onRefresh && (
            <PullToRefresh onRefresh={onRefresh} />
          )}
          <main id="main-content" aria-busy={navigating}>
            {!online && (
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
            {navigating && (
              <span className="visually-hidden" role="status">
                {say(OPENING[destination])}
              </span>
            )}
            {children}
            <footer>
              <div className="footer-brand">
                <ShieldCheck size={15} />
                <span>{"SEAL"}</span>
              </div>
              <nav
                className="footer-resources"
                aria-label={t("SEAL resources")}
              >
                {items.some((item) => item.page === "status") ? (
                  <button
                    className="text-button"
                    onClick={() => navigate("status")}
                  >
                    {t("Status")}
                  </button>
                ) : (
                  <a href="/?page=status">{t("Status")}</a>
                )}
                {items.some((item) => item.page === "gas") ? (
                  <button
                    className="text-button"
                    onClick={() => navigate("gas")}
                  >
                    {t("Gas")}
                  </button>
                ) : (
                  <a href="/?page=gas">{t("Gas")}</a>
                )}
                {!appShell && !sidebar && (
                  <a href={DOCS} target="_blank" rel="noopener noreferrer">
                    {t("Docs")} <ArrowUpRight size={12} aria-hidden="true" />
                  </a>
                )}
                <a
                  href={X_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={t("SEAL on X (@sealpoolapp, opens in a new tab)")}
                >
                  <XMark size={11} /> {"@sealpoolapp"}{" "}
                  <ArrowUpRight size={12} aria-hidden="true" />
                </a>
                {!appShell && <GitHubLink />}
              </nav>
            </footer>
          </main>
          <aside
            ref={registerDock}
            className="side-dock"
            aria-label={t("Details")}
          />
        </div>
      </div>
      <MobileNavigation
        page={destination}
        items={items}
        incoming={incoming}
        locked={navigationLocked}
        navigate={navigate}
        onNavigateIntent={onNavigateIntent}
      />
    </div>
  );
}

/** Said to a screen reader while a page opens. */
const OPENING: Record<Page, string> = {
  overview: en("Opening overview…"),
  shield: en("Opening shield…"),
  swap: en("Opening swap…"),
  notes: en("Opening shielded transfers…"),
  activity: en("Opening activity…"),
  pool: en("Opening pool…"),
  settings: en("Opening settings…"),
  gas: en("Opening gas…"),
  aml: en("Opening proof of funds…"),
  status: en("Opening status…"),
  relayers: en("Opening relayers…"),
};
/**
 * Pages always in the top bar's "More ⌄" on wide screens (and in the bottom
 * bar's More on phones), after any tabs the bar has no room for. The sandbox
 * supplies example data for these same pages.
 */
const SECONDARY: readonly Page[] = ["gas", "aml", "status", "relayers"];
/** Rendered width of an element, or 0 when absent. */
const widthOf = (element: Element | null | undefined) =>
  element ? element.getBoundingClientRect().width : 0;

/**
 * Fold the top bar to its width: measure the links (from a hidden copy, so
 * folded ones count too), the always-shown parts and each foldable part, then
 * choose what stays. Foldable parts are measured while shown and remembered
 * while folded, so the choice is stable and never oscillates.
 */
function useNavFit(
  pagesKey: string,
  incoming: number,
  environment: boolean,
  /** "More ⌄" is in the bar whatever fits, not only once something folds. */
  menuAlways: boolean,
  sidebar: boolean,
) {
  const bar = useRef<HTMLElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const remembered = useRef({ pill: 0, tools: 0, language: 0, network: 0 });
  const [value, setValue] = useState<NavFit>(() => fullNav());
  const [mobile, setMobile] = useState(false);
  const current = useRef(value);
  current.current = value;
  useLayoutEffect(() => {
    const header = bar.current;
    const copy = measure.current;
    if (!header || !copy || sidebar) return;
    const media = window.matchMedia(PHONE_QUERY);
    const update = () => {
      const actions = header.querySelector<HTMLElement>(".topbar-actions");
      const brand = header.querySelector<HTMLElement>(".brand");
      if (!actions || !brand) return;
      const style = getComputedStyle(header);
      const barGap = parseFloat(style.columnGap) || 0;
      const actionGap = parseFloat(getComputedStyle(actions).columnGap) || 0;
      const width =
        header.clientWidth -
        (parseFloat(style.paddingLeft) || 0) -
        (parseFloat(style.paddingRight) || 0);
      // Shown foldable parts: measure and remember; folded ones: remembered.
      const part = (name: "pill" | "tools" | "network") => {
        const element = actions.querySelector(`[data-fold="${name}"]`);
        if (element) remembered.current[name] = widthOf(element) + actionGap;
        return { shown: Boolean(element), width: remembered.current[name] };
      };
      const pill = part("pill"),
        tools = part("tools"),
        network = part("network");
      // The language icon is among the tools, but folds before them.
      const language = actions.querySelector(".language-picker");
      if (language) {
        remembered.current.language =
          widthOf(language) +
          (parseFloat(getComputedStyle(language).marginLeft) || 0) +
          (parseFloat(getComputedStyle(language.parentElement!).columnGap) ||
            0);
        remembered.current.tools -= remembered.current.language;
      }
      const shownFolds =
        (pill.shown ? pill.width : 0) +
        (tools.shown ? tools.width : 0) +
        (network.shown ? network.width : 0);
      const brandWidth =
        widthOf(brand) + (parseFloat(getComputedStyle(brand).marginRight) || 0);
      const fixed =
        brandWidth + barGap * 2 + (widthOf(actions) - shownFolds) + 4;
      const links = Array.from(
        copy.querySelectorAll<HTMLElement>("[data-page]"),
      ).map((element) => ({
        page: element.dataset.page as Page,
        width: widthOf(element),
      }));
      const linkGap =
        parseFloat(
          getComputedStyle(header.querySelector(".topnav-tabs") ?? header)
            .columnGap,
        ) || 0;
      // Wide screens show "More ⌄" in words; phones, an icon.
      const desktop = !media.matches;
      const shown = header.querySelector(".nav-menu-trigger");
      const trigger =
        (shown && shown.classList.contains("nav-more") === desktop
          ? widthOf(shown)
          : desktop
            ? 80
            : 44) + linkGap;
      const always = menuAlways && desktop;
      // Before the first measurement of a folded part, assume its usual size.
      // A "More ⌄" that is always there is part of the bar, not of what folds.
      const next = fitNav({
        width,
        fixed: fixed + (always ? trigger : 0),
        links,
        linkGap,
        pill: environment ? pill.width || 90 : 0,
        tools: remembered.current.tools || 4 * 38 + 4 * actionGap,
        language: remembered.current.language || 38,
        network: network.width || 130 + actionGap,
        menu: always ? 0 : trigger,
        mobile: media.matches,
      });
      setMobile(media.matches);
      if (!sameFit(next, current.current)) setValue(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    observer.observe(copy);
    const actions = header.querySelector(".topbar-actions");
    if (actions) observer.observe(actions);
    media.addEventListener("change", update);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", update);
    };
  }, [pagesKey, incoming, environment, menuAlways, sidebar]);
  return {
    bar,
    measure,
    value: sidebar ? fullNav() : value,
    mobile: !sidebar && mobile,
  };
}

const SIDEBAR_KEY = "seal:sidebar";
function useDesktopLayout() {
  const desktop = !usePhonePage();
  const [wide, setWide] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const toggle = () => {
    setCollapsed(!collapsed);
    try {
      if (collapsed) localStorage.removeItem(SIDEBAR_KEY);
      else localStorage.setItem(SIDEBAR_KEY, "collapsed");
    } catch {
      // The control remains usable when preferences cannot be saved.
    }
  };
  useLayoutEffect(() => {
    if (!desktop) return;
    try {
      setCollapsed(localStorage.getItem(SIDEBAR_KEY) === "collapsed");
    } catch {
      // Start with labels if local preferences are unavailable.
    }
    const query = matchMedia("(min-width: 1021px)");
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [desktop]);
  return { desktop, sidebar: desktop && wide, collapsed, toggle };
}
