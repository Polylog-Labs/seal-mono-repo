import { admittedFetch } from "@seal-pool/sdk";
import { en } from "../../shared/i18n/core";
import type { Config } from "./types";
import {
  IntentServiceRequestError,
  relayRetryAfter,
  relayRetryDelay,
} from "./relay-queue";

/** The service may have accepted the signed request. Poll its ID and the chain;
 * never ask for another signature or automatically submit another request. */
export class RelaySubmissionUncertainError extends Error {}

/** One call to the configured relayer's `/relay/<path>`, with one bounded retry after a 429. */
export async function relayCall(
  config: Config,
  path: string,
  body: unknown,
  request: typeof fetch,
  signal?: AbortSignal,
  retried = false,
): Promise<Record<string, unknown>> {
  if (!config.relayerUrl)
    throw new Error("No intent service is configured for this deployment.");
  const init: RequestInit = {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined
      ? {}
      : {
          body: JSON.stringify(body, (_, value) =>
            typeof value === "bigint" ? value.toString() : value,
          ),
        }),
    signal: AbortSignal.any([
      AbortSignal.timeout(
        path === "quote"
          ? 12_000
          : path.startsWith("status/")
            ? 10_000
            : 90_000,
      ),
      ...(signal ? [signal] : []),
    ]),
  };
  let response: Response;
  try {
    response = await admittedFetch(
      request,
      `${config.relayerUrl.replace(/\/$/, "")}/relay/${path}`,
      init,
    );
  } catch {
    signal?.throwIfAborted();
    if (path === "submit")
      throw new RelaySubmissionUncertainError(
        "The submission response was lost.",
      );
    throw new Error(
      path === "quote"
        ? en("The fee quote service could not be reached. Try again shortly.")
        : en(
            "The intent service could not be reached. Refresh your positions before retrying.",
          ),
    );
  }
  const cooldown = relayRetryAfter(response);
  if (cooldown !== undefined) {
    // A 429 rejects admission before execution. Retain the exact signed body and
    // encrypted envelope for one bounded retry; ambiguous failures still surface.
    if (!retried) {
      await relayRetryDelay(
        cooldown * 1000,
        signal ?? AbortSignal.timeout(65_000),
      );
      return relayCall(config, path, body, request, signal, true);
    }
    throw new Error(
      `The intent service is busy. Retry in ${cooldown} seconds.`,
    );
  }
  let data: Record<string, unknown>;
  try {
    data = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Error("Invalid intent service response");
  } catch {
    if (path === "submit")
      throw new RelaySubmissionUncertainError(
        "The submission response was unreadable.",
      );
    throw new Error(
      `The intent service returned an unreadable response (${response.status}).`,
    );
  }
  if (!response.ok && path === "submit" && response.status >= 500)
    throw new RelaySubmissionUncertainError(
      "Unavailable: checking whether the order was accepted.",
    );
  if (!response.ok)
    throw new IntentServiceRequestError(
      data.error,
      response.status,
      data.reason,
    );
  return data;
}
