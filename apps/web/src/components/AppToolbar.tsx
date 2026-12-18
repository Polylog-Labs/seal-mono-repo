import type { ReactNode } from "react";
import { ChevronLeft, Settings } from "lucide-react";
import { usePhonePage } from "../../../shared/use-phone-layout";
import { say, t } from "../../../shared/i18n/core";
import { NetworkMenu } from "../NetworkMenu";
import { backFromPanel } from "../modal-state";
import { appShell } from "../platform/shell";
import type { Config } from "../types";
import { AppBrand } from "./AppBrand";
import { DOCS } from "./DocumentationLink";
import { LanguageMenu } from "./LanguageMenu";
import { NavMenu } from "./NavMenu";
import { NavigationButton } from "./NavigationButton";
import type { AssetSelection, ShellNavigation } from "./use-shell-navigation";

export function AppToolbar({
  nav,
  config,
  asset,
  celebration,
  notifications,
  children,
}: {
  nav: ShellNavigation;
  config: Config;
  asset?: AssetSelection;
  celebration: number;
  notifications?: ReactNode;
  children: ReactNode;
}) {
  const {
    sidebar,
    title,
    heading,
    incoming,
    settings,
    navigate,
    destination,
    tabs,
    more,
    onNavigateIntent,
    fit,
  } = nav;
  const phonePage = usePhonePage();
  const inSettings = phonePage && destination === "settings";
  return (
    <header
      className="topbar topnav"
      ref={fit.bar}
      data-section={
        asset ? "asset" : destination === "overview" ? undefined : destination
      }
    >
      {asset || inSettings ? (
        <button
          className={sidebar ? "icon-button asset-back" : "brand asset-back"}
          type="button"
          aria-label={t("Back")}
          onClick={() => {
            if (backFromPanel()) return;
            if (asset) asset.back();
            else navigate("overview");
          }}
        >
          <ChevronLeft size={inSettings ? 26 : 24} aria-hidden="true" />
        </button>
      ) : (
        !sidebar && <AppBrand navigate={navigate} celebration={celebration} />
      )}
      {!sidebar && (
        <div className="topnav-links">
          <nav className="topnav-tabs" aria-label={t("Main navigation")}>
            {tabs
              .filter((item) => !fit.value.folded.includes(item.page))
              .map((item) => (
                <NavigationButton key={item.page} item={item} nav={nav} />
              ))}
          </nav>
          {fit.mobile && settings ? (
            inSettings ? (
              notifications
            ) : (
              <button
                type="button"
                className="icon-button topnav-icon"
                aria-label={say(settings.label)}
                onPointerEnter={() => onNavigateIntent?.("settings")}
                onFocus={() => onNavigateIntent?.("settings")}
                onTouchStart={() => onNavigateIntent?.("settings")}
                onClick={() => navigate("settings")}
              >
                <Settings size={22} aria-hidden="true" />
              </button>
            )
          ) : (
            (more.length > 0 || !fit.value.language) && (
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
                          icon: <settings.icon size={18} aria-hidden="true" />,
                          active: destination === "settings",
                          select: () => navigate("settings"),
                        },
                      ]
                    : undefined
                }
                footer={
                  !fit.value.language ? (
                    <>
                      {fit.value.tools > 1 && (
                        <NetworkMenu
                          config={config}
                          onBack={() => navigate("overview")}
                        />
                      )}
                      <LanguageMenu row={fit.mobile} />
                      {fit.value.tools > 0 && notifications}
                    </>
                  ) : undefined
                }
              />
            )
          )}
        </div>
      )}
      {/* Natural link widths, so the bar knows what fits before showing it. */}
      <div className="topnav-measure" aria-hidden="true" ref={fit.measure}>
        {tabs.map((item) => (
          <span key={item.page} className="nav-item" data-page={item.page}>
            <span>{say("navLabel" in item ? item.navLabel : item.label)}</span>
            {item.page === "notes" && incoming > 0 && (
              <span className="nav-count">{incoming}</span>
            )}
          </span>
        ))}
      </div>
      <h1 ref={heading} tabIndex={-1} className="topnav-title">
        {asset?.symbol ?? say(title)}
      </h1>

      {children}
    </header>
  );
}
