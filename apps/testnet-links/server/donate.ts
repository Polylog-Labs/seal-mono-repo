// Give payment links you already funded to the relayer's public dispenser, from
// a text file with one link a line or a campaign's inventory.sqlite. --iphone
// keeps them for the iPhone app. Prints counts only, never a link.
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import config from "../../../config/sepolia/testnet-config.json" with { type: "json" };

const retryDelay = 12_000;

/** The links' codes, once each. A campaign's issued links stay out. */
export function codes(path: string): string[] {
  if (!existsSync(path)) throw new Error("No such file: " + path);
  const head = readFileSync(path).subarray(0, 15).toString("latin1");
  let found: string[];
  if (head === "SQLite format 3") {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      found = db
        .prepare("SELECT code FROM tickets WHERE receipt IS NULL")
        .all()
        .map((row) => String(row.code));
    } finally {
      db.close();
    }
  } else {
    const lines = readFileSync(path, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim());
    found = lines.filter(Boolean).map((line, index) => {
      const code = /#claim=([\w-]+)$/.exec(line)?.[1];
      if (!code) throw new Error(`Entry ${index + 1} is not a payment link.`);
      return code;
    });
  }
  return [...new Set(found)];
}

/** Donate each link once. Retry only while the relayer waits for the transfer. */
export async function donateAll(
  links: string[],
  app: boolean,
  relayer: string,
  wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
) {
  const result = { added: 0, already: 0, failed: 0 };
  for (const code of links) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(relayer + "/relay/testnet/donate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, ...(app && { app: true }) }),
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      }).catch(() => undefined);
      if (response?.status === 404)
        throw new Error("The relayer runs without the test payment dispenser.");
      // 425: transfer not visible yet. Nothing was stored.
      if (response?.status === 425 && attempt < 150) {
        await wait(retryDelay);
        continue;
      }
      if (response?.ok) result.added++;
      else if (response?.status === 409) result.already++;
      else result.failed++;
      break;
    }
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const path = args.find((arg) => !arg.startsWith("--"));
  const unknown = args.find(
    (arg) => arg.startsWith("--") && arg !== "--iphone",
  );
  if (!path || unknown) {
    console.error("Usage: donate.ts LINKS_FILE [--iphone]");
    process.exitCode = 1;
  } else {
    const app = args.includes("--iphone");
    const links = codes(path);
    console.log(
      `Giving ${links.length} links to ${config.relayerUrl}${app ? ", for the iPhone app only" : ""}.`,
    );
    const { added, already, failed } = await donateAll(
      links,
      app,
      config.relayerUrl,
    );
    console.log(`Added ${added}. Already there ${already}. Failed ${failed}.`);
    if (failed) process.exitCode = 1;
  }
}
