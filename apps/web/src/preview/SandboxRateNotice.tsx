import { t } from "../../../shared/i18n/core";
import type { ComponentProps } from "react";
import { PublicRateStatus } from "../components/PublicRateStatus";
import "./sandbox-rate-notice.css";

/**
 * The sandbox Overview's rates, shown only when they need the person: rates that failed or went
 * stale, with their retry. While rates are current or loading it takes no room. The header says
 * this is the sandbox (its pill and the network button); Start empty and Reset demo are in
 * Settings.
 */
export function SandboxRateNotice(
  rates: ComponentProps<typeof PublicRateStatus>,
) {
  return (
    <section className="sandbox-rate-notice" aria-label={t("Reference rates")}>
      <PublicRateStatus {...rates} />
    </section>
  );
}
