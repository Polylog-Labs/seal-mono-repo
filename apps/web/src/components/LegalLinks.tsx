import { t } from "../../../shared/i18n/core";

export function LegalLinks() {
  return (
    <div className="legal-links">
      <a href="https://sealpool.app/privacy" target="_blank" rel="noreferrer">
        {t("Privacy policy")}
      </a>
      <a href="https://sealpool.app/tos" target="_blank" rel="noreferrer">
        {t("Terms of service")}
      </a>
    </div>
  );
}
