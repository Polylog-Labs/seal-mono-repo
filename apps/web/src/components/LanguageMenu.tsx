import { popupType } from "../../../shared/apple-webkit";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Languages } from "lucide-react";
import { LOCALES, t, type Locale } from "../../../shared/i18n/core";
import { chooseLanguage, useLocale } from "../language";
import "./language-menu.css";

/** Languages by their own names, so anyone can find theirs whatever the app shows now. */
export function LanguageMenu({ row = false }: { row?: boolean }) {
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    selected.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  function choose(next: Locale) {
    setOpen(false);
    trigger.current?.focus();
    setFailed(false);
    void chooseLanguage(next).catch(() => setFailed(true));
  }
  function keys(event: ReactKeyboardEvent) {
    if (event.key === "Escape") {
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
      return;
    }
    const options = Array.from(
      root.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]',
      ) ?? [],
    );
    const at = options.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? options.length - 1
          : event.key === "ArrowDown"
            ? at + 1
            : event.key === "ArrowUp"
              ? at - 1
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    options[(next + options.length) % options.length].focus();
  }
  return (
    <div
      className="language-picker"
      ref={root}
      onBlur={(event) => {
        // A null target is Safari's pointer click; pointerdown outside still closes the menu.
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={row ? "nav-menu-row" : "icon-button topnav-icon"}
        aria-label={t("Language")}
        aria-haspopup={popupType("menu")}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Languages size={19} aria-hidden="true" />
        {row && <span>{t("Language")}</span>}
      </button>
      {open && (
        <div
          className="language-menu"
          role="menu"
          aria-label={t("Language")}
          onKeyDown={keys}
        >
          {LOCALES.map((entry) => (
            <button
              key={entry.locale}
              ref={entry.locale === locale ? selected : undefined}
              type="button"
              role="menuitemradio"
              aria-checked={entry.locale === locale}
              lang={entry.locale}
              onClick={() => choose(entry.locale)}
            >
              {entry.name}
            </button>
          ))}
        </div>
      )}
      {failed && (
        <span className="language-failed" role="alert">
          {t("Couldn’t load that language. Try again.")}
        </span>
      )}
    </div>
  );
}
