import { ShieldAlert } from "lucide-react";
import { InfoTooltip } from "./InfoTooltip";
import { ISSUER_FREEZE_NOTE, issuerCanFreeze } from "../issuer-freeze";
import { say, t } from "../../../shared/i18n/core";

/** An info tooltip on USDC and USDT: their issuers can freeze them. */
export function IssuerFreezeNote({ symbol }: { symbol: string | undefined }) {
  if (!issuerCanFreeze(symbol)) return null;
  return (
    <InfoTooltip
      label={t("{asset} can be frozen by its issuer", { asset: symbol! })}
      icon={<ShieldAlert size={14} aria-hidden="true" />}
    >
      {say(ISSUER_FREEZE_NOTE)}
    </InfoTooltip>
  );
}
