import { ArrowUpRight } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { appShell } from "../platform/shell";

export const DOCS = "https://docs.sealpool.app/";

export function DocumentationLink() {
  if (!appShell) return null;
  return (
    <div className="setting-row">
      <a
        className="text-button"
        href={DOCS}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t("Docs")} <ArrowUpRight size={16} aria-hidden="true" />
      </a>
    </div>
  );
}
