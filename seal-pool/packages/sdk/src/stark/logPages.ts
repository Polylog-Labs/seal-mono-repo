import type { EventFilter, Log, Provider } from "ethers";

/** Maximum number of blocks in one log query. */
export const LOG_SPAN = 50_000;
/**
 * Pages a query may halve in a row on a failure that a smaller page can avoid but that does not say
 * so (a timeout, a 5xx or a 413), before the failure is the caller's: an RPC that is down fails
 * after this many requests, not after halving down to one block.
 */
export const LOG_SHRINKS = 8;

interface Failure {
  message?: string;
  data?: unknown;
  code?: unknown;
  status?: number;
  response?: { statusCode?: number; status?: number };
  error?: { message?: string; data?: unknown; code?: unknown };
}

function messageOf(error: unknown) {
  const cause = error as Failure | null;
  return [
    cause?.message ?? error,
    cause?.data,
    cause?.error?.message,
    cause?.error?.data,
  ]
    .filter((text) => typeof text === "string" || text === error)
    .join(" ");
}

function httpStatus(error: unknown): number | undefined {
  const cause = error as Failure | null;
  const status =
    cause?.status ?? cause?.response?.statusCode ?? cause?.response?.status;
  return typeof status === "number" ? status : undefined;
}

const throttled = (error: unknown) =>
  httpStatus(error) === 429 ||
  /(?:^|http\s+)429\b|rate[ _-]?limit|too many requests|quota|throttl|beyond current head/i.test(
    messageOf(error),
  );

// A smaller page can satisfy a block or response size limit. Rate limits,
// unavailable heads and transport failures belong to the caller's retry policy.
// Some servers say only "invalid params" and put the limit itself in `data`.
function rangeLimited(error: unknown): { blocks?: number } | undefined {
  if (throttled(error)) return undefined;
  const message = messageOf(error);
  if (
    !/block range|range limit|response size|query returned more|too many (blocks|results|logs)|(?:limit|maximum|exceed).*\b(blocks|results|logs|records)\b/i.test(
      message,
    )
  )
    return undefined;
  const blocks = Number(
    /\bmaximum (?:of |is )?([\d,]+) blocks\b/i
      .exec(message)?.[1]
      .replaceAll(",", ""),
  );
  return { blocks: blocks > 0 ? blocks : undefined };
}

/**
 * A failure a dense range can cause without naming a limit: the server timed out, failed (5xx)
 * or refused the request or its answer as too large (413). A smaller page may pass, so it is
 * halved, at most `LOG_SHRINKS` times in a row. Rate limits never shrink a page.
 */
function maybeTooLarge(error: unknown): boolean {
  if (throttled(error)) return false;
  const status = httpStatus(error);
  if (
    status !== undefined &&
    (status === 413 || (status >= 500 && status < 600))
  )
    return true;
  const cause = error as Failure | null;
  if (cause?.code === "TIMEOUT" || cause?.error?.code === "TIMEOUT")
    return true;
  return /\btime[d ]?\s?out\b|timeout|\b413\b|payload too large|entity too large|\b50[0-4]\b|bad gateway|gateway time|internal server error|service unavailable/i.test(
    messageOf(error),
  );
}

/** One page of `logRanges`: the logs of blocks `from..through`, inclusive. */
export interface LogRange {
  from: number;
  through: number;
  logs: Log[];
}

/**
 * The same filter on successive inclusive ranges, each with the blocks it covers. On a size error,
 * take the limit the server states, or halve the page it saw, including a short final page. On a
 * timeout, a 5xx or a 413, halve the page too, at most `LOG_SHRINKS` times in a row. Later pages
 * keep the smaller size. Backward reads start at the newest end of the range, including
 * after a split, so a caller can stop as soon as it has enough recent activity.
 */
export async function* logRanges(
  provider: Provider,
  filter: EventFilter,
  from: number,
  through: number,
  direction: "forward" | "backward" = "forward",
): AsyncGenerator<LogRange> {
  let span = LOG_SPAN;
  let shrinks = 0;
  const backward = direction === "backward";
  while (from <= through) {
    const start = backward ? Math.max(from, through - span + 1) : from;
    const end = backward ? through : Math.min(through, from + span - 1);
    let logs: Log[];
    try {
      logs = await provider.getLogs({
        ...filter,
        fromBlock: start,
        toBlock: end,
      });
    } catch (error) {
      const asked = end - start + 1;
      const limit = rangeLimited(error);
      if (limit && start !== end) {
        span =
          limit.blocks && limit.blocks < asked
            ? limit.blocks
            : Math.floor(asked / 2);
        continue;
      }
      if (
        !limit &&
        start !== end &&
        shrinks < LOG_SHRINKS &&
        maybeTooLarge(error)
      ) {
        shrinks++;
        span = Math.floor(asked / 2);
        continue;
      }
      throw error;
    }
    shrinks = 0;
    yield { from: start, through: end, logs };
    if (backward) through = start - 1;
    else from = end + 1;
  }
}

/** The logs of `logRanges`, page by page. */
export async function* logPages(
  provider: Provider,
  filter: EventFilter,
  from: number,
  through: number,
): AsyncGenerator<Log[]> {
  for await (const page of logRanges(provider, filter, from, through))
    yield page.logs;
}
