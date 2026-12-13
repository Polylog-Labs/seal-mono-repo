// Release preflight for the wallet and landing security.txt records.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const publicPolicy = "https://sealpool.app/security-policy.txt";
const sites = [
  {
    url: "https://app.sealpool.app/.well-known/security.txt",
    directory: "apps/web",
  },
  {
    url: "https://sealpool.app/.well-known/security.txt",
    directory: "apps/landing",
  },
];

export function verifyContactRecord(
  record: string,
  canonical: string,
  contacts: string[],
  policies: string[],
  now = Date.now(),
  renewWithinDays = 0,
): void {
  const fields = new Map<string, string[]>();
  for (const raw of record.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) throw new Error("Malformed security.txt field");
    const name = line.slice(0, separator).toLowerCase();
    const values = fields.get(name) ?? [];
    values.push(line.slice(separator + 1).trim());
    fields.set(name, values);
  }
  // RFC 9116 orders contacts by preference. Preserve the release owner’s approved list.
  for (const [field, expected] of Object.entries({
    canonical: [canonical],
    contact: contacts,
    policy: policies,
  })) {
    const values = fields.get(field) ?? [];
    if (
      !expected.length ||
      values.length !== expected.length ||
      expected.some((value, index) => values[index] !== value)
    )
      throw new Error(
        `${field} must match the approved value for ${canonical}`,
      );
  }
  const expires = fields.get("expires") ?? [];
  const timestamp =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
  if (
    expires.length !== 1 ||
    !timestamp.test(expires[0]) ||
    !(Date.parse(expires[0]) > now)
  )
    throw new Error(`Missing, invalid or expired Expires at ${canonical}`);
  if (Date.parse(expires[0]) <= now + renewWithinDays * 86_400_000)
    throw new Error(`Renew security.txt at ${canonical} by ${expires[0]}`);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { values } = parseArgs({
    options: {
      contact: { type: "string", multiple: true },
      policy: { type: "string", multiple: true },
      published: { type: "boolean" },
      "renew-within-days": { type: "string" },
    },
  });
  const { contact, policy } = values;
  const days = values["renew-within-days"] ?? "0";
  if (!/^\d+$/.test(days) || !Number.isSafeInteger(Number(days)))
    throw new Error("--renew-within-days needs a nonnegative whole number");
  if (
    !contact?.length ||
    !policy?.length ||
    contact.some(
      (uri) => !["mailto:", "https:"].includes(new URL(uri).protocol),
    ) ||
    policy.some((uri) => new URL(uri).protocol !== "https:")
  )
    throw new Error(
      "Supply --contact with the approved reporting URI and --policy with its HTTPS policy URL.",
    );
  async function text(url: string, path: string) {
    if (!values.published)
      return readFile(new URL("../../" + path, import.meta.url), "utf8");
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (
      response.status !== 200 ||
      !/^text\/plain(?:;|$)/i.test(response.headers.get("content-type") ?? "")
    )
      throw new Error(
        `Expected plain text at ${url} (HTTP ${response.status})`,
      );
    return response.text();
  }
  if (policy.includes(publicPolicy)) {
    const source = await readFile(
      new URL("../../apps/landing/public/security-policy.txt", import.meta.url),
      "utf8",
    );
    if (
      (await text(publicPolicy, "apps/landing/dist/security-policy.txt")) !==
      source
    )
      throw new Error("Disclosure policy differs from the reviewed file");
  }
  for (const site of sites) {
    const record = await text(
      site.url,
      site.directory + "/dist/.well-known/security.txt",
    );
    verifyContactRecord(
      record,
      site.url,
      contact,
      policy,
      Date.now(),
      Number(days),
    );
    console.log(
      `Verified ${values.published ? "published" : "built"} security.txt for ${new URL(site.url).host}`,
    );
  }
}
