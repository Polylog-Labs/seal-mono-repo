import type { EventFilter, Log, Provider } from "ethers";

/** Maximum number of blocks in one log query. */
export const LOG_SPAN = 50_000;

// A smaller page can satisfy a block or response size limit. Rate limits,
// unavailable heads and transport failures belong to the caller's retry policy.
// Some servers say only "invalid params" and put the limit itself in `data`.
function rangeLimited(error: unknown): { blocks?: number } | undefined {
  const cause = error as {
    message?: string;
    data?: unknown;
    status?: number;
    response?: { statusCode?: number };
    error?: { message?: string; data?: unknown };
  } | null;
  if (cause?.status === 429 || cause?.response?.statusCode === 429)
    return undefined;
  const message = [
    cause?.message ?? error,
    cause?.data,
    cause?.error?.message,
    cause?.error?.data,
  ]
    .filter((text) => typeof text === "string" || text === error)
    .join(" ");
  if (
    /(?:^|http\s+)429\b|rate[ _-]?limit|too many requests|quota|throttl|beyond current head/i.test(
      message,
    )
  )
    return undefined;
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

/** The same filter on successive inclusive ranges. On a size error, take the limit
 * the server states, or halve the page it saw, including a short final page. */
export async function* logPages(
  provider: Provider,
  filter: EventFilter,
  from: number,
  through: number,
): AsyncGenerator<Log[]> {
  let span = LOG_SPAN;
  while (from <= through) {
    const end = Math.min(through, from + span - 1);
    let logs: Log[];
    try {
      logs = await provider.getLogs({
        ...filter,
        fromBlock: from,
        toBlock: end,
      });
    } catch (error) {
      const limit = rangeLimited(error);
      if (from === end || !limit) throw error;
      const asked = end - from + 1;
      span =
        limit.blocks && limit.blocks < asked
          ? limit.blocks
          : Math.floor(asked / 2);
      continue;
    }
    yield logs;
    from = end + 1;
  }
}
