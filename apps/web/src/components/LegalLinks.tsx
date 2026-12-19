import { t } from "../../../shared/i18n/core";

export function LegalLinks({ support = false }: { support?: boolean }) {
  const links = [
    ["https://sealpool.app/privacy", t("Privacy policy")],
    ["https://sealpool.app/tos", t("Terms of service")],
  ];
  if (support) links.push(["https://sealpool.app/support", t("App support")]);
  return (
    <div className="legal-links">
      {/* Give WebKit one accessible name on the full link. Otherwise iOS
          focuses just the text, even though the whole row accepts a tap. */}
      {links.map(([href, label]) => (
        <a
          key={href}
          href={href}
          target="_blank"
          rel="noreferrer"
          aria-label={label}
        >
          <span aria-hidden="true">{label}</span>
        </a>
      ))}
    </div>
  );
}
