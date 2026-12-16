import { useState } from "react";
import { useSidebarLayout } from "../../../shared/use-phone-layout";

const SIDEBAR_KEY = "seal:sidebar";
export function useSidebar(enabled: boolean) {
  const wide = useSidebarLayout();
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_KEY) === "collapsed";
    } catch {
      return false;
    }
  });
  const toggle = () => {
    setCollapsed(!collapsed);
    try {
      if (collapsed) localStorage.removeItem(SIDEBAR_KEY);
      else localStorage.setItem(SIDEBAR_KEY, "collapsed");
    } catch {
      // The control remains usable when preferences cannot be saved.
    }
  };
  return { sidebar: enabled && wide, collapsed, toggle };
}
