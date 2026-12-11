import type { IncomingMessage, ServerResponse } from "node:http";
import rules from "../../../config/deposit-screening.json" with { type: "json" };

const DAY = 86_400_000;
const commitUrl = "https://api.github.com/repos/dawsbot/eth-labels/commits/v1";
type Snapshot = { revision: string; checkedAt: number; addresses: string[] };

export function collectAddresses(
  rows: unknown,
  accounts: boolean,
  addresses: Set<string>,
) {
  if (!Array.isArray(rows) || !rows.length)
    throw new Error("Missing label rows");
  for (const row of rows) {
    if (
      typeof row?.label !== "string" ||
      typeof row.address !== "string" ||
      (accounts && row.nameTag != null && typeof row.nameTag !== "string")
    )
      throw new Error("Invalid label row");
    const label = row.label.toLowerCase();
    if (
      rules.labels.includes(label) ||
      label.includes(rules.labelContains) ||
      label.endsWith(rules.labelSuffix) ||
      (accounts &&
        row.nameTag?.toLowerCase().includes(rules.accountNameContains))
    ) {
      if (!/^0x[0-9a-f]{40}$/i.test(row.address))
        throw new Error("Invalid listed address");
      addresses.add(row.address.toLowerCase());
    }
  }
}

/** Only a complete, single-revision snapshot replaces the previous one. */
export async function refreshSnapshot(
  previous?: Snapshot,
  request = fetch,
): Promise<Snapshot> {
  // Budget the whole refresh, including both exports, so a cold browser can await a cached fallback.
  const signal = AbortSignal.timeout(30_000);
  const get = async (url: string, accept: string) => {
    const response = await request(url, {
      headers: { Accept: accept, "User-Agent": "seal-deposit-screening" },
      signal,
    });
    if (!response.ok) throw new Error("Label source unavailable");
    return response;
  };
  const revision = (
    await (await get(commitUrl, "application/vnd.github.sha")).text()
  ).trim();
  if (!/^[0-9a-f]{40}$/.test(revision))
    throw new Error("Invalid source revision");
  if (revision === previous?.revision)
    return { ...previous, checkedAt: Date.now() };
  const addresses = new Set<string>();
  for (const table of ["accounts", "tokens"]) {
    const url = `https://raw.githubusercontent.com/dawsbot/eth-labels/${revision}/data/json/${table}.json`;
    collectAddresses(
      await (await get(url, "application/json")).json(),
      table === "accounts",
      addresses,
    );
  }
  if (!addresses.size) throw new Error("Empty deposit screening list");
  return { revision, checkedAt: Date.now(), addresses: [...addresses].sort() };
}

let saved: Snapshot | undefined;
let pending: Promise<void> | undefined;
let retryAt = 0;
export function depositScreeningEnabled(env: NodeJS.ProcessEnv) {
  return (
    env.VERCEL_ENV === "production" || env.VITE_DEPOSIT_SCREENING === "true"
  );
}

export async function serveDepositScreening(
  request: IncomingMessage,
  response: ServerResponse,
  enabled: boolean,
) {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "GET") {
    response.statusCode = 405;
    response.end();
    return;
  }
  if (!enabled) {
    response.statusCode = 204;
    response.end();
    return;
  }
  const now = Date.now();
  if (now >= retryAt && (!saved || now >= saved.checkedAt + DAY)) {
    pending ??= refreshSnapshot(saved)
      .then((snapshot) => {
        saved = snapshot;
      })
      .catch(() => {
        retryAt = Date.now() + 60_000;
      })
      .finally(() => {
        pending = undefined;
      });
    await pending;
  }
  if (!saved) {
    response.statusCode = 503;
    response.setHeader("Retry-After", "60");
    response.end();
    return;
  }
  response.setHeader("Content-Type", "application/json");
  response.setHeader(
    "Vercel-CDN-Cache-Control",
    `public, s-maxage=${Math.max(0, Math.floor((saved.checkedAt + DAY - Date.now()) / 1000))}`,
  );
  response.end(JSON.stringify(saved));
}

export default function depositScreening(
  request: IncomingMessage,
  response: ServerResponse,
) {
  return serveDepositScreening(
    request,
    response,
    depositScreeningEnabled(process.env),
  );
}
