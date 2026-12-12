import { isAccountAction, type AccountAction } from "./ActionCard";
import { isSealAddressText } from "../../seal-pool/packages/sdk/src/paymentAddressFormat";

export interface ActionIntent {
  action: AccountAction;
  asset: string;
  amount: string;
  recipient?: string;
  destination?: string;
}
/** Form drafts use the URL fragment so they are not sent to the host or analytics. */
export function actionIntentHash(intent: ActionIntent) {
  return (
    "#action=" +
    new URLSearchParams({
      action: intent.action,
      asset: intent.asset,
      amount: intent.amount,
      ...(intent.recipient ? { recipient: intent.recipient } : {}),
      ...(intent.destination ? { destination: intent.destination } : {}),
    }).toString()
  );
}
export function readActionIntent(hash: string): ActionIntent | undefined {
  if (!hash.startsWith("#action=") || hash.length > 4096) return;
  const params = new URLSearchParams(hash.slice(8));
  const action = params.get("action");
  const asset = params.get("asset") ?? "";
  const amount = params.get("amount") ?? "";
  const recipient = params.get("recipient") ?? "";
  const destination = params.get("destination") ?? "";
  if (
    !isAccountAction(action) ||
    !/^[a-zA-Z]{2,8}$/.test(asset) ||
    !/^\d{0,18}(\.\d{0,18})?$/.test(amount) ||
    (recipient &&
      !isSealAddressText(recipient) &&
      !/^0x[0-9a-fA-F]{40}$/.test(recipient)) ||
    (destination &&
      (!/^[a-zA-Z]{2,8}$/.test(destination) || destination === asset))
  )
    return;
  return {
    action,
    asset,
    amount,
    ...(recipient ? { recipient } : {}),
    ...(destination ? { destination } : {}),
  };
}
