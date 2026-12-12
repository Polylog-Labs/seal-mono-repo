import type { ReactNode } from "react";
import "./settings-page.css";

/**
 * The settings page: one column read top to bottom. Your experience comes
 * first and Dev last; each app supplies its sections in that order.
 */
export function SettingsPage({ children }: { children: ReactNode }) {
  return <div className="settings-page">{children}</div>;
}
