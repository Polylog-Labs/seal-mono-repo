import { en } from "../../shared/i18n/core.ts";

/**
 * The one place the issuer-freeze wording lives, so it can change in one edit (after the pool
 * redeems straight to the recipient, the wording changes).
 */
export const ISSUER_FREEZE_NOTE = en(
  "USDC and USDT can be frozen by their issuers. Circle froze USDC in sanctioned Tornado Cash contracts in 2022. ETH, WETH and wstETH can't be frozen.",
);

const FREEZABLE = new Set(["USDC", "USDT"]);
export const issuerCanFreeze = (symbol: string | undefined) =>
  Boolean(symbol && FREEZABLE.has(symbol));
/** The note for `symbol`, or undefined when its issuer can't freeze it. */
export const issuerFreezeNote = (symbol: string | undefined) =>
  issuerCanFreeze(symbol) ? ISSUER_FREEZE_NOTE : undefined;
