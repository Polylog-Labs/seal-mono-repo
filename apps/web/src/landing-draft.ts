import { readActionIntent } from "../../shared/action-intent";
import type { AccountAccessState } from "./account-access";
import type { TokenSymbol } from "./assets";
import { preferredSwapToken } from "./swap-asset";

/**
 * A form the landing page's "Continue in the app" prepared, in the URL
 * fragment. It fills a form; it never submits one.
 */
export type LandingDraft<Symbol extends string = TokenSymbol> =
  | {
      action: "deposit" | "withdraw" | "send";
      asset: Symbol;
      amount: string;
      /** A send's recipient. A withdrawal's destination never comes from a link. */
      recipient?: string;
    }
  | { action: "swap"; asset: Symbol; amount: string; destination: Symbol };

/**
 * The landing draft in `hash`, when every asset it names is one of `symbols`
 * (what this network offers). Anything else is no draft, and is left alone.
 */
export function readLandingDraft<Symbol extends string>(
  hash: string,
  symbols: readonly Symbol[],
): LandingDraft<Symbol> | undefined {
  const offered = (symbol: string): symbol is Symbol =>
    symbols.includes(symbol as Symbol);
  const intent = readActionIntent(hash);
  const asset = intent?.asset ?? "";
  if (!intent || !offered(asset)) return;
  const { amount } = intent;
  if (intent.action === "swap") {
    // An unnamed or unavailable destination falls back to another asset.
    const named = intent.destination ?? "";
    const destination = offered(named)
      ? named
      : preferredSwapToken(symbols, asset);
    if (!destination || destination === asset) return;
    return { action: "swap", asset, amount, destination };
  }
  return {
    action: intent.action,
    asset,
    amount,
    ...(intent.action === "send" && intent.recipient
      ? { recipient: intent.recipient }
      : {}),
  };
}

/** What a waiting draft does next. */
export type LandingDraftStep =
  /** Fill the form now. */
  | "apply"
  /** Open the account step (unlock, or create / restore) first. */
  | "unlock"
  /** The account is opening or syncing, an account step is open, or an access notice shows. */
  | "wait"
  /** The person closed the account step: the draft is dropped. */
  | "drop";

/**
 * The real app fills a draft's form only once the account it needs is open
 * and synced: a locked account shows unlock first, a new visitor the account
 * setup, then the filled form.
 */
export function landingDraftStep(state: {
  /** False for a draft the page can fill without an account. */
  needsAccount: boolean;
  /** Something is running: an action, or the account opening or syncing. */
  busy: boolean;
  /** The account is open and synced. */
  ready: boolean;
  /** An account is open, perhaps not yet synced. */
  opened: boolean;
  access: AccountAccessState;
  /** This draft already opened the account step. */
  prompted: boolean;
  /** An account step is open in the dock: setup is never interrupted. */
  panelOpen: boolean;
}): LandingDraftStep {
  if (state.busy || state.panelOpen) return "wait";
  if (state.ready || !state.needsAccount) return "apply";
  if (state.opened) return "wait";
  // An access problem shows its own notice; the draft waits for the account.
  if (state.access !== "locked" && state.access !== "closed") return "wait";
  return state.prompted ? "drop" : "unlock";
}
