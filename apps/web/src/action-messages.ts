import { en } from "../../shared/i18n/core";

/** Copy shared by action completion and Settings → Dev fixtures. */
export const ACTION_SUCCESS = {
  deposit: en("Deposit confirmed. Your private balance has been updated."),
  withdraw: en(
    "Withdrawal confirmed. The assets are in the destination wallet.",
  ),
  swap: en("Swap confirmed. Your new asset is in your private balance."),
  combine: en("Payments claimed and balances combined."),
};
