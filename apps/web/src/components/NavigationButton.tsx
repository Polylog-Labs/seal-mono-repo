import { plural, say } from "../../../shared/i18n/core";
import type { ShellNavigation } from "./use-shell-navigation";

export function NavigationButton({
  item,
  nav,
}: {
  item: ShellNavigation["items"][number];
  nav: ShellNavigation;
}) {
  const { destination, sidebar, incoming, navigate, onNavigateIntent } = nav;
  return (
    <button
      type="button"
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
      <span>
        {say("navLabel" in item ? item.navLabel : item.label, "navigation")}
      </span>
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
