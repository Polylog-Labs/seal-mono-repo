import { en } from "../../shared/i18n/core.ts";

/** The exposure applies to all three tokens, including their idle positions. */
export const ISSUER_FREEZE_NOTE = en(
  "Issuers can freeze USDC, USDT and EURC. If an issuer blocks the pool, idle withdrawals of that token can stop.",
);

const FREEZABLE = new Set(["USDC", "USDT", "EURC"]);
export const issuerCanFreeze = (symbol: string | undefined) =>
  Boolean(symbol && FREEZABLE.has(symbol));
/** The notice for a supported issuer-controlled stablecoin. */
export const issuerFreezeNote = (symbol: string | undefined) =>
  issuerCanFreeze(symbol) ? ISSUER_FREEZE_NOTE : undefined;
