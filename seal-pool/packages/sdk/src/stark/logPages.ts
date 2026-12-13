import type { EventFilter, Log, Provider } from "ethers";

/** Maximum number of blocks in one log query. */
export const LOG_SPAN = 50_000;

// A smaller page can satisfy a block or response size limit. Rate limits,
// unavailable heads and transport failures belong to the caller's retry policy.
function rangeLimited(error: unknown) {
  const cause = error as {
    message?: string;
    status?: number;
    response?: { statusCode?: number };
    error?: { message?: string };
  } | null;
  if (cause?.status === 429 || cause?.response?.statusCode === 429)
    return false;
  const message = [cause?.message ?? error, cause?.error?.message].join(" ");
  if (
    /(?:^|http\s+)429\b|rate[ _-]?limit|too many requests|quota|throttl|beyond current head/i.test(
      message,
    )
  )
    return false;
  return /block range|range limit|response size|query returned more|too many (blocks|results|logs)|(?:limit|maximum|exceed).*\b(blocks|results|logs|records)\b/i.test(
    message,
  );
}

/** The same filter on successive inclusive ranges. On a size error, halve
 * the page the provider actually saw, including a short final page. */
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
      if (from === end || !rangeLimited(error)) throw error;
      span = Math.floor((end - from + 1) / 2);
      continue;
    }
    yield logs;
    from = end + 1;
  }
}
