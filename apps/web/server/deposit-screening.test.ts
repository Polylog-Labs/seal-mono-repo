import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import {
  collectAddresses,
  depositScreeningEnabled,
  refreshSnapshot,
} from "./deposit-screening";
const a = "0x" + "ab".repeat(20);
const b = "0x" + "cd".repeat(20);
const sha = "a".repeat(40);
it("uses one source commit, applies the policy to both exports, and checks only the revision on an unchanged day", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(sha))
    .mockResolvedValueOnce(
      Response.json([
        {
          address: a.toUpperCase(),
          label: "exchange",
          nameTag: "XYZ Exploiter",
        },
        { address: a, label: "bybit-exploit" },
        { address: b, label: "blocked" },
      ]),
    )
    .mockResolvedValueOnce(Response.json([{ address: b, label: "scam" }]))
    .mockResolvedValueOnce(new Response(sha));
  const result = await refreshSnapshot(undefined, request);
  expect(result.addresses).toEqual([a, b]);
  expect(request.mock.calls.slice(1).map(([url]) => url)).toEqual(
    ["accounts", "tokens"].map(
      (t) =>
        `https://raw.githubusercontent.com/dawsbot/eth-labels/${sha}/data/json/${t}.json`,
    ),
  );
  expect((await refreshSnapshot(result, request)).addresses).toBe(
    result.addresses,
  );
  expect(request).toHaveBeenCalledTimes(4);
});
it("matches sanctions and attack labels, ignores broad categories and rejects incomplete data", () => {
  for (const label of [
    "ofac-sanctions-lists",
    "ofac-sanctioned",
    "cpimp-attack",
    "heist",
    "phish-hack",
  ]) {
    const found = new Set<string>();
    collectAddresses([{ address: a, label }], false, found);
    expect(found.has(a)).toBe(true);
  }
  const found = new Set<string>();
  expect(() =>
    collectAddresses([{ address: b, label: "heist", nameTag: 1 }], true, found),
  ).toThrow("Invalid label row");
  collectAddresses(
    [{ address: b, label: "blocked", nameTag: "Some Exploiter" }],
    false,
    found,
  );
  expect(found.size).toBe(0);
  expect(() => collectAddresses([], true, found)).toThrow();
  expect(() =>
    collectAddresses([{ address: "truncated", label: "exploit" }], true, found),
  ).toThrow();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules(); // Each handler test starts without a cached snapshot or retry time.
});

async function serve(method = "GET") {
  const handler = (await import("./deposit-screening")).default;
  const req = new IncomingMessage(new Socket());
  req.method = method;
  const res = new ServerResponse(req);
  const end = vi.spyOn(res, "end").mockReturnValue(res);
  await handler(req, res);
  return { res, body: end.mock.calls[0][0] };
}

it.each([undefined, "false", "1", "TRUE"])(
  "does not fetch or serve a list in production without explicit opt-in (%s)",
  async (value) => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VITE_DEPOSIT_SCREENING", value);
    const fetchList = vi.fn();
    vi.stubGlobal("fetch", fetchList);
    const { res, body } = await serve();
    expect(fetchList).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(204);
    expect(body).toBeUndefined();
  },
);

it("uses the same opt-in for a local build", () => {
  expect(depositScreeningEnabled({})).toBe(false);
  expect(depositScreeningEnabled({ VITE_DEPOSIT_SCREENING: "true" })).toBe(true);
});

it("serves the last complete snapshot through an outage and preserves its verification time", async () => {
  vi.useFakeTimers();
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("VITE_DEPOSIT_SCREENING", "true");
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(sha))
    .mockResolvedValueOnce(Response.json([{ address: a, label: "heist" }]))
    .mockResolvedValueOnce(Response.json([{ address: b, label: "scam" }]))
    .mockResolvedValueOnce(new Response("b".repeat(40)))
    .mockResolvedValueOnce(Response.json([{ address: b, label: "heist" }]))
    .mockRejectedValueOnce(new Error("tokens unavailable"));
  vi.stubGlobal("fetch", request);
  async function read() {
    const { res, body } = await serve();
    expect(res.statusCode).toBe(200);
    return JSON.parse(String(body));
  }
  const original = await read();
  vi.setSystemTime(Date.now() + 2 * 86_400_000);
  expect(await read()).toEqual(original);
  expect(await read()).toEqual(original);
  expect(request).toHaveBeenCalledTimes(6);
});

it("rejects an invalid revision and a complete download with no listed addresses", async () => {
  const unlisted = () => Response.json([{ address: a, label: "exchange" }]);
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("truncated"))
    .mockResolvedValueOnce(new Response(sha))
    .mockResolvedValueOnce(unlisted())
    .mockResolvedValueOnce(unlisted());
  await expect(refreshSnapshot(undefined, request)).rejects.toThrow(
    "Invalid source revision",
  );
  await expect(refreshSnapshot(undefined, request)).rejects.toThrow(
    "Empty deposit screening list",
  );
});

it("shares a failed cold refresh and serves a complete list after the retry delay", async () => {
  vi.useFakeTimers();
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("VITE_DEPOSIT_SCREENING", "true");
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(sha))
    .mockResolvedValueOnce(Response.json([{ address: a, label: "heist" }]))
    .mockResolvedValueOnce(Response.json([{ address: b, label: "scam" }]));
  vi.stubGlobal("fetch", request);
  expect((await serve("POST")).res.statusCode).toBe(405);
  expect(request).not.toHaveBeenCalled();
  for (const { res, body } of await Promise.all([serve(), serve()])) {
    expect(res.statusCode).toBe(503);
    expect(res.getHeader("Retry-After")).toBe("60");
    expect(body).toBeUndefined();
  }
  vi.setSystemTime(Date.now() + 59_999);
  expect((await serve()).res.statusCode).toBe(503);
  expect(request).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 1);
  const { res, body } = await serve();
  expect(res.statusCode).toBe(200);
  expect(JSON.parse(String(body))).toEqual({
    revision: sha,
    addresses: [a, b],
    checkedAt: Date.now(),
  });
  expect(request).toHaveBeenCalledTimes(4);
});
