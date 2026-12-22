import { en } from "../../shared/i18n/core";
export function intentServiceError(error: unknown, fallback: string): string {
  switch (error) {
    case "invalid_intent":
      return en(
        "The intent is invalid or its terms have expired. Review the terms before submitting again.",
      );
    case "submission_conflict":
      return en(
        "This intent conflicts with a saved submission. Refresh to check its status before continuing.",
      );
    case "inputs_reserved":
      return en(
        "An earlier intent using these funds or this account nonce has already been signed. Resume that intent to check its status. This new request was not accepted.",
      );
    case "superseded":
      return en(
        "A newer intent replaced this request before it was signed. Check the newer intent's status.",
      );
    case "insufficient_balance":
      return en(
        "Queued: the service executor needs more ETH for gas. Your intent is saved.",
      );
    case "daily_budget":
      return en(
        "Queued: the service has reached its daily gas budget. Your intent is saved.",
      );
    case "gas_limit":
      return en(
        "Queued: this transaction exceeds the service's gas limit. Your intent is saved.",
      );
    case "signing_paused":
      return en("Queued: service signing is paused. Your intent is saved.");
    case "production_busy":
      return en(
        "Queued: the service is handling requests on Ethereum and Base first. Your intent is saved.",
      );
    case "not_profitable_or_pricing_unavailable":
      return en(
        "Queued: execution pricing is currently unavailable or exceeds the reviewed fee. Your intent is saved.",
      );
    case "broadcast_pending":
      return en(
        "The service is retrying the saved transaction. It may raise its gas fee without changing your signed action or charging you an additional fee.",
      );
    case "executor_nonce_gap":
      return en(
        "Queued: the service is recovering an earlier transaction. Your intent is saved and will be processed once it clears.",
      );
    case "executor_nonce_consumed":
      return en(
        "The service is checking which transaction confirmed. Your intent is saved; check status before retrying.",
      );
    case "replacement_fee_cap":
    case "replacement_budget":
    case "replacement_limit":
    case "replacement_gas_limit":
      return en(
        "The service cannot speed up this transaction within its execution limits. Your intent is saved; check status before retrying.",
      );
    case "executor_not_plain_account":
      return en(
        "The service executor needs operator attention to recover an earlier transaction. Your intent is saved.",
      );
    case "rpc_unavailable":
      return en(
        "The service cannot reach the blockchain RPC. Your proof is saved; check status and retry shortly.",
      );
    case "deployment_unavailable":
      return en(
        "The service could not verify the deployed contracts. Your proof is saved; retry after the service configuration is checked.",
      );
    case "simulation_failed":
      return en(
        "The smart contract rejected this transaction during simulation. Refresh your account and review the action again.",
      );
    case "recovery_storage_unavailable":
      return en(
        "The service could not save its recovery journal. Check the saved intent's status before retrying.",
      );
    case "service_at_capacity":
      return en(
        "The service's execution queue is full. Your proof is saved; retry shortly.",
      );
    case "execution_response_timeout":
      return en(
        "The service is still processing this intent. Your proof is saved; check its status before retrying.",
      );
    case "simulation_complete":
    case "simulation_only":
      return en(
        "The service is in simulation mode. No transaction was sent; your notes remain available.",
      );
    case "expired":
      return en(
        "The intent expired. Your notes remain available; review a new action.",
      );
    case "transaction_reverted":
      return en(
        "The transaction reverted on-chain. Refresh to reconcile your notes before reviewing again.",
      );
    case "deposit_address_listed":
      return en("This address is on the relayer’s deposit screening list.");
    case "admission_unavailable":
      return en(
        "Intent execution is temporarily unavailable. Check status before retrying the saved request.",
      );
    default:
      return typeof error === "string" && error ? error : fallback;
  }
}

export class IntentServiceRequestError extends Error {
  readonly definitelyRejected: boolean;
  constructor(
    readonly serviceCode: unknown,
    readonly status: number,
    reason?: unknown,
  ) {
    super(
      intentServiceError(
        serviceCode,
        en`Intent service request failed (${status}).`,
      ),
    );
    if (
      serviceCode === "simulation_failed" &&
      typeof reason === "string" &&
      /^[A-Za-z]{1,40}$/.test(reason)
    )
      this.message = en`The transaction failed on-chain simulation (${reason}). No transaction was sent; your notes remain available. Refresh and review the action again.`;
    this.definitelyRejected =
      (status === 403 && serviceCode === "deposit_address_listed") ||
      (status === 409 && serviceCode === "inputs_reserved") ||
      (status === 422 &&
        ["invalid_intent", "simulation_failed", "simulation_complete"].includes(
          String(serviceCode),
        ));
  }
}
export function relayRetryAfter(response: Response): number | undefined {
  if (response.status !== 429) return undefined;
  const value = response.headers.get("retry-after");
  if (!value || !/^\d{1,2}$/.test(value)) return 15;
  return Math.max(1, Math.min(60, Number(value)));
}

/** Stop cooldown work when the account closes or a fee selection changes. */
export function relayRetryDelay(
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}
