import { t } from "../../../shared/i18n/core";
import { SealMascot } from "../SealMascot";
import type { Page } from "./navigation";

export function AppBrand({
  navigate,
  celebration,
}: {
  navigate: (page: Page) => void;
  celebration: number;
}) {
  return (
    <a
      className="brand"
      aria-label={t("SEAL home")}
      href="#"
      onClick={(event) => {
        event.preventDefault();
        navigate("overview");
      }}
    >
      <SealMascot celebration={celebration} />
      <span aria-hidden="true">
        {"seal"}
        <span className="brand-dot">.</span>
      </span>
    </a>
  );
}
