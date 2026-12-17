import { ArrowUpRight, ShieldCheck } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { appShell } from "../platform/shell";
import { DOCS } from "./DocumentationLink";
import { XMark, X_URL } from "./XLink";
import type { ShellNavigation } from "./use-shell-navigation";
import { GitHubLink } from "./GitHubLink";

export function AppFooter({ nav }: { nav: ShellNavigation }) {
  const { items, navigate, sidebar } = nav;
  return (
    <footer>
      <div className="footer-brand">
        <ShieldCheck size={15} />
        <span>{"SEAL"}</span>
      </div>
      <nav className="footer-resources" aria-label={t("SEAL resources")}>
        {items.some((item) => item.page === "status") ? (
          <button className="text-button" onClick={() => navigate("status")}>
            {t("Status")}
          </button>
        ) : (
          <a href="/?page=status">{t("Status")}</a>
        )}
        {items.some((item) => item.page === "gas") ? (
          <button className="text-button" onClick={() => navigate("gas")}>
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
  );
}
