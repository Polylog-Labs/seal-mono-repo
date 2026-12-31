import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronDown, ChevronsUpDown, List } from "lucide-react";
import { LOCALES, isLocale, t } from "../../../shared/i18n/core";
import {
  chooseLanguage,
  systemLanguage,
  useLanguagePreference,
  useLocale,
} from "../language";
import { hostedWalletOrigin } from "../network";
import { appShell, iPhoneApp } from "../platform/shell";
import "./settings-page.css";

/**
 * The settings page: one column read top to bottom. Your experience comes
 * first and Dev last; each app supplies its sections in that order.
 */
export function SettingsPage({ children }: { children: ReactNode }) {
  return <div className="settings-page">{children}</div>;
}

/** The whole row opens the platform picker. Language names stay in their own language. */
export function LanguageSetting() {
  const locale = useLocale();
  const preference = useLanguagePreference();
  const [failed, setFailed] = useState(false);
  const ios = iPhoneApp();
  const value = ios ? preference : locale;
  const system = systemLanguage();
  const automatic = t("Automatic ({language})", {
    language: LOCALES.find((entry) => entry.locale === system)!.name,
  });
  return (
    <>
      <label className="setting-row settings-language">
        <strong>{t("Language")}</strong>
        <span aria-hidden="true">
          {value === "system"
            ? automatic
            : LOCALES.find((entry) => entry.locale === value)!.name}
          <ChevronsUpDown size={16} />
        </span>
        <select
          aria-label={t("Language")}
          value={value}
          onChange={(event) => {
            const next = event.currentTarget.value;
            if (next !== "system" && !isLocale(next)) return;
            setFailed(false);
            void chooseLanguage(next).catch(() => setFailed(true));
          }}
        >
          {ios && <option value="system">{automatic}</option>}
          {LOCALES.map((entry) => (
            <option key={entry.locale} value={entry.locale} lang={entry.locale}>
              {entry.name}
            </option>
          ))}
        </select>
      </label>
      {failed && (
        <p role="alert">{t("Couldn’t load that language. Try again.")}</p>
      )}
    </>
  );
}

/** Keep the wallet open. Installed apps open the dashboards in the system browser. */
export function SettingsDashboardLink({
  path,
}: {
  path: "/stats" | "/relayer";
}) {
  return (
    <a
      className="button secondary settings-dashboard-link"
      href={appShell ? hostedWalletOrigin + path : path}
      target="_blank"
      rel="noreferrer"
    >
      {path === "/stats" ? t("View pool") : t("Relayer dashboard")}
      <ArrowUpRight size={15} aria-hidden="true" />
    </a>
  );
}

/** Use the platform picker with the headings actually on this network.
 * Keep the section order and translated names in one place. */
export function SettingsSections() {
  const picker = useRef<HTMLSelectElement>(null);
  const [targets, setTargets] = useState<HTMLElement[]>([]);
  const locale = useLocale();
  useLayoutEffect(() => {
    const page = picker.current?.closest(".settings-page");
    if (!page) return;
    const update = () =>
      setTargets(
        Array.from(
          page.querySelectorAll<HTMLElement>(
            ":scope > section > .panel-heading h2, :scope > section > h2, :scope > details > summary",
          ),
        ),
      );
    update();
    const observer = new MutationObserver(update);
    observer.observe(page, { childList: true });
    return () => observer.disconnect();
  }, [locale]);
  const label = t("Jump to section");
  return (
    <label className="settings-sections" title={label}>
      <List size={20} aria-hidden="true" />
      <ChevronDown size={14} aria-hidden="true" />
      <select
        ref={picker}
        aria-label={label}
        value="0"
        onChange={(event) => {
          const target = targets[Number(event.currentTarget.value)];
          const section = target?.closest("section, details");
          if (!section?.isConnected) return;
          if (section instanceof HTMLDetailsElement) section.open = true;
          else target.tabIndex = -1;
          target.focus({ preventScroll: true });
          section.scrollIntoView({ block: "start" });
        }}
      >
        {targets.map((target, i) => (
          <option key={i} value={i}>
            {target.textContent}
          </option>
        ))}
      </select>
    </label>
  );
}
