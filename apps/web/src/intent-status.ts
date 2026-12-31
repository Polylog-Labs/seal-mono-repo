import { en, say } from "../../shared/i18n/core";

/** Service observations are progress hints. Only verified chain evidence completes an action. */
export const intentStages = [
  "unknown",
  "received",
  "processing",
  "queued",
  "picked_up",
  "simulating",
  "executing",
  "signed",
  "broadcast",
  "confirming",
  "confirmed",
  "deferred",
  "rejected",
  "expired",
  "reverted",
  "superseded",
] as const;
export type IntentStage = (typeof intentStages)[number];
export interface IntentStatusEvent {
  stage: IntentStage;
  at: number;
  revision: number;
  reason?: string;
}
export interface IntentStatus {
  stage: IntentStage;
  accepted?: boolean;
  revision?: number;
  updatedAt?: number;
  attempt?: number;
  retryAt?: number;
  reason?: string;
  transactionHash?: string;
  history: IntentStatusEvent[];
  observedAt: number;
  reconnecting?: boolean;
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const stage = (value: unknown): IntentStage | undefined =>
  intentStages.includes(value as IntentStage)
    ? (value as IntentStage)
    : undefined;
const integer = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

export function readIntentStatus(
  value: unknown,
  previous?: IntentStatus,
  now = Date.now(),
): IntentStatus {
  const wire = object(value);
  const progress = object(wire.progress);
  const revision = integer(progress.revision);
  const accepted = [
    "queued",
    "deferred",
    "signed",
    "broadcast",
    "confirmed",
  ].includes(String(wire.state));
  // Concurrent submission/status responses can arrive in the opposite order.
  if (
    revision !== undefined &&
    previous?.revision !== undefined &&
    revision < previous.revision &&
    !(previous.accepted !== true && accepted)
  )
    return { ...previous, reconnecting: false, observedAt: now };
  const reason =
    typeof wire.reason === "string" && /^[a-z_]{1,80}$/.test(wire.reason)
      ? wire.reason
      : typeof wire.error === "string" && /^[a-z_]{1,80}$/.test(wire.error)
        ? wire.error
        : undefined;
  let current =
    stage(progress.stage) ??
    stage(wire.executionState) ??
    stage(wire.state) ??
    "unknown";
  if (current === "rejected") {
    if (reason === "expired" || reason === "superseded") current = reason;
    if (reason === "transaction_reverted") current = "reverted";
  }
  if (current === "queued" && reason) current = "deferred";
  const hash =
    typeof wire.transactionHash === "string" &&
    /^0x[0-9a-f]{64}$/i.test(wire.transactionHash)
      ? wire.transactionHash
      : undefined;
  if (current === "unknown" && previous && previous.stage !== "unknown")
    return { ...previous, reconnecting: true, observedAt: now };
  const history = new Map(
    (previous?.history ?? []).map((event) => [event.revision, event]),
  );
  if (Array.isArray(progress.history))
    for (const item of progress.history.slice(-24)) {
      const event = object(item),
        eventStage = stage(event.stage),
        at = integer(event.at),
        rev = integer(event.revision);
      if (
        eventStage &&
        at !== undefined &&
        at <= 253402300799 &&
        rev !== undefined
      )
        history.set(rev, {
          stage: eventStage,
          at,
          revision: rev,
          ...(typeof event.reason === "string" &&
          /^[a-z_]{1,80}$/.test(event.reason)
            ? { reason: event.reason }
            : {}),
        });
    }
  return {
    stage: current,
    accepted,
    revision,
    updatedAt: integer(progress.updatedAt),
    attempt: integer(progress.attempt),
    retryAt:
      integer(progress.retryAt) !== undefined &&
      Number(progress.retryAt) <= 253402300799
        ? Number(progress.retryAt)
        : undefined,
    reason,
    transactionHash: hash ?? previous?.transactionHash,
    history: [...history.values()]
      .sort((a, b) => a.revision - b.revision)
      .slice(-24),
    observedAt: now,
    reconnecting: reason === "status_unavailable",
  };
}

const titles: Record<IntentStage, string> = {
  unknown: en("Checking intent status"),
  received: en("Intent received"),
  processing: en("Intent is being processed"),
  queued: en("Waiting for a solver"),
  picked_up: en("Intent has been picked up by a solver"),
  simulating: en("Solver is checking execution"),
  executing: en("Intent is being executed"),
  signed: en("Transaction prepared · Sending to the network"),
  broadcast: en("Transaction submitted · Waiting for confirmation"),
  confirming: en("Transaction included · Confirming on-chain"),
  confirmed: en("Verifying on-chain confirmation"),
  deferred: en("Execution delayed · Waiting to retry"),
  rejected: en("Intent rejected"),
  expired: en("Intent expired"),
  reverted: en("Transaction reverted"),
  superseded: en("Intent replaced"),
};
const reasons: Record<string, string> = {
  insufficient_balance: en("The solver needs more ETH to pay gas."),
  daily_budget: en("The solver has reached its daily gas budget."),
  gas_limit: en("The intent exceeds the solver's current gas limit."),
  signing_paused: en("The solver has paused transaction signing."),
  production_busy: en(
    "The solver is handling requests on Ethereum and Base first.",
  ),
  not_profitable_or_pricing_unavailable: en(
    "Waiting for gas costs and pricing to fit your signed execution fee.",
  ),
  rpc_unavailable: en("The service cannot currently reach the blockchain."),
  deployment_unavailable: en(
    "The service cannot currently verify the deployed contracts.",
  ),
  recovery_storage_unavailable: en(
    "The service is waiting for its recovery storage.",
  ),
  deferred_storage_unavailable: en(
    "The service is retrying its queue storage.",
  ),
  executor_nonce_gap: en(
    "The solver is recovering an earlier transaction before executing this intent.",
  ),
  executor_nonce_consumed: en(
    "The service is checking which transaction confirmed.",
  ),
  worker_recovering: en(
    "The previous solver attempt stopped responding. Waiting for recovery.",
  ),
  execution_unavailable: en(
    "The solver could not complete this attempt and will retry.",
  ),
  execution_response_timeout: en(
    "Processing is taking longer than expected. Your intent is still being tracked.",
  ),
  service_at_capacity: en("The service is processing other intents."),
  broadcast_pending: en(
    "The service is retrying the saved transaction's broadcast.",
  ),
  replacement_fee_cap: en(
    "A faster transaction would exceed the solver's gas fee limit.",
  ),
  replacement_budget: en(
    "A faster transaction would exceed the solver's gas budget.",
  ),
  replacement_limit: en(
    "The solver has reached its transaction replacement limit.",
  ),
  replacement_gas_limit: en(
    "The transaction needs more gas than the signed limit.",
  ),
  executor_not_plain_account: en(
    "The solver needs operator attention to recover an earlier transaction.",
  ),
  expired: en(
    "The execution deadline has passed. Checking for any earlier on-chain execution.",
  ),
  superseded: en("A newer intent replaced this unsigned request."),
  simulation_failed: en(
    "The contract rejected this intent during simulation. Review the action again.",
  ),
  simulation_reverted: en(
    "The contract rejected this intent during simulation. Review the action again.",
  ),
  invalid_intent: en(
    "The intent is invalid or its terms have expired. Review the action again.",
  ),
  invalid_envelope: en("The service could not validate the encrypted intent."),
  transaction_reverted: en(
    "The transaction failed on-chain. Refresh your account before trying again.",
  ),
  simulation_complete: en(
    "Simulation completed. This service is in simulation mode; no transaction was sent.",
  ),
  admission_unavailable: en(
    "Intent execution is temporarily unavailable. Checking the saved request.",
  ),
  stale_signing_snapshot: en(
    "The network advanced during simulation. The relayer will check the request again before signing.",
  ),
};
export function intentStatusTitle(status: IntentStatus): string {
  return status.reconnecting
    ? en("Reconnecting to the intent service")
    : titles[status.stage];
}
export function intentStatusDetail(status: IntentStatus): string {
  if (status.reconnecting)
    return en`Last known status: ${titles[status.stage]}. Checking the saved intent and blockchain; do not submit again.`;
  if (status.reason && Object.hasOwn(reasons, status.reason))
    return reasons[status.reason];
  switch (status.stage) {
    case "unknown":
      return en(
        "Checking whether the intent service accepted your order. Do not submit it again.",
      );
    case "received":
    case "processing":
      return en(
        "The service is validating your saved intent and its authorization.",
      );
    case "queued":
      return en(
        "Your intent is accepted and waiting for a solver to start work.",
      );
    case "picked_up":
      return en("A solver is now working on your intent.");
    case "simulating":
      return en(
        "The solver is checking the contract call and execution conditions.",
      );
    case "executing":
      return en(
        "The solver is preparing and sending the transaction. Execution is not yet confirmed.",
      );
    case "signed":
      return en(
        "The signed transaction is saved. Waiting for the network to acknowledge it.",
      );
    case "broadcast":
    case "confirming":
    case "confirmed":
      return en(
        "SEAL is checking the transaction on-chain. Your balance updates after verified confirmation.",
      );
    case "deferred":
      return en(
        "The solver will retry when execution conditions allow, before the intent expires.",
      );
    case "rejected":
      return en(
        "The service stopped execution. SEAL will reconcile any transaction already sent.",
      );
    default:
      return en(
        "Checking the original intent and its on-chain outcome. Do not submit it again.",
      );
  }
}
export function intentStatusMessage(status: IntentStatus): string {
  return `${say(intentStatusTitle(status))}. ${say(intentStatusDetail(status))}`;
}

/** Observe a long-running POST without retrying it or cancelling service-owned execution. */
export async function observeIntentSubmission<T>(
  submit: () => Promise<T>,
  poll: (signal: AbortSignal) => Promise<unknown>,
  observe: (value: unknown) => void,
  unavailable: () => void,
): Promise<T> {
  const controller = new AbortController();
  const watch = (async () => {
    let checks = 0;
    while (!controller.signal.aborted) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          controller.signal.removeEventListener("abort", finish);
          resolve();
        };
        // Capture short admission/solver stages while the POST is pending.
        // Back off for long-running requests without overlapping status reads.
        const timer = setTimeout(finish, checks++ < 20 ? 750 : 5000);
        controller.signal.addEventListener("abort", finish, { once: true });
      });
      if (controller.signal.aborted) break;
      try {
        const value = await poll(controller.signal);
        if (!controller.signal.aborted) observe(value);
      } catch {
        if (!controller.signal.aborted) unavailable();
      }
    }
  })();
  try {
    const value = await submit();
    observe(value);
    return value;
  } finally {
    controller.abort();
    await watch;
  }
}
