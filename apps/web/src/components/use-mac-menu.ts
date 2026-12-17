import { useEffect, useLayoutEffect, useRef } from "react";
import { currentLocale } from "../../../shared/i18n/core";
import type { MacAction } from "../platform/mac-menu";
import type { ShellNavigation } from "./use-shell-navigation";

/** Keep one native menu installed and deliver commands only to the current page. */
export function useMacMenu({
  mac,
  nav,
  held,
  navigationLocked,
  onLock,
  onRefresh,
}: {
  mac?: boolean;
  nav: ShellNavigation;
  held: boolean;
  navigationLocked: boolean;
  onLock?: () => void;
  onRefresh?: () => Promise<unknown>;
}) {
  const { items, navigate } = nav;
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
}
