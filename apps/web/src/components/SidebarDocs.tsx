import { ArrowUpRight, BookOpen } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { DOCS } from "./DocumentationLink";

export function SidebarDocs() {
  const label = t("Docs");
  return (
    <a
      className="nav-item sidebar-docs"
      href={DOCS}
      target="_blank"
      rel="noopener noreferrer"
      title={label}
      aria-label={label}
    >
      <BookOpen size={17} aria-hidden="true" />
      <span>
        {label}
        <ArrowUpRight size={13} aria-hidden="true" />
      </span>
    </a>
  );
}
