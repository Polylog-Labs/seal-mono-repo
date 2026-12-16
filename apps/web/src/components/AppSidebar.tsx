import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { AppBrand } from "./AppBrand";
import { NavigationButton } from "./NavigationButton";
import type { ShellNavigation } from "./use-shell-navigation";
import { appShell } from "../platform/shell";
import { SidebarDocs } from "./SidebarDocs";

export function AppSidebar({
  nav,
  celebration,
  collapsed,
  toggle,
}: {
  nav: ShellNavigation;
  celebration: number;
  collapsed: boolean;
  toggle: () => void;
}) {
  const { tabs, secondary, settings, navigate } = nav;
  const sidebarAction = collapsed ? t("Expand sidebar") : t("Collapse sidebar");
  const itemButton = (item: ShellNavigation["items"][number]) => (
    <NavigationButton key={item.page} item={item} nav={nav} />
  );
  return (
    <nav className="mac-sidebar" aria-label={t("Main navigation")}>
      <header className="sidebar-header">
        <AppBrand navigate={navigate} celebration={celebration} />
      </header>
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
  );
}
