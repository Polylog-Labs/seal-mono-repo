import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bell, BellRing, Check } from "lucide-react";
import { popupType } from "../../../../shared/apple-webkit";
import { plural, t } from "../../../../shared/i18n/core";
import "./notifications.css";

/** Shared popover. The sandbox provides only its demo events and never reads
 * a saved account, its backup status, or its payment history. */
export function NotificationBell({
  count,
  name,
  hasReminder,
  children,
}: {
  count: number;
  name?: string;
  hasReminder?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  return (
    <div className="notifications" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="icon-button topnav-icon notifications-button"
        aria-label={
          count
            ? plural(count, "Notifications, # new", "Notifications, # new")
            : t("Notifications")
        }
        aria-expanded={open}
        aria-haspopup={popupType("dialog")}
        onClick={() => setOpen(!open)}
      >
        <Bell size={19} aria-hidden="true" />
        {count > 0 && <span className="notifications-dot" aria-hidden="true" />}
      </button>
      {open && (
        <div
          className="notifications-menu"
          role="dialog"
          aria-label={t("Notifications")}
        >
          <div className="notifications-heading">
            <strong>{t("Notifications")}</strong>
            {name && <span>{name}</span>}
          </div>
          {!count && !hasReminder && (
            <div className="notifications-empty">
              <span className="notifications-empty-mark" aria-hidden="true">
                <BellRing size={20} />
                <Check size={11} strokeWidth={3} />
              </span>
              <strong>{t("You’re all caught up.")}</strong>
              <p>{t("Payments and account reminders appear here.")}</p>
            </div>
          )}
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}
