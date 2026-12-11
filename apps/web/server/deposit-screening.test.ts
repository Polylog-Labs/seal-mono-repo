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
});

it("enables screening on Vercel production and requires an opt-in for a clone", async () => {
  expect(depositScreeningEnabled({})).toBe(false);
  expect(depositScreeningEnabled({ VITE_DEPOSIT_SCREENING: "true" })).toBe(
    true,
  );
  expect(
    depositScreeningEnabled({
      VERCEL_ENV: "production",
      VITE_DEPOSIT_SCREENING: "false",
    }),
  ).toBe(true);

  vi.stubEnv("VERCEL_ENV", undefined);
  vi.stubEnv("VITE_DEPOSIT_SCREENING", undefined);
  const fetchList = vi.fn();
  vi.stubGlobal("fetch", fetchList);
  const handler = (await import("./deposit-screening")).default;
  const req = new IncomingMessage(new Socket());
  req.method = "GET";
  const res = new ServerResponse(req);
  vi.spyOn(res, "end").mockReturnValue(res);
  await handler(req, res);
  expect(res.statusCode).toBe(204);
  expect(fetchList).not.toHaveBeenCalled();
});

it("serves the last complete snapshot through an outage and preserves its verification time", async () => {
  vi.useFakeTimers();
  vi.stubEnv("VERCEL_ENV", "production");
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(sha))
    .mockResolvedValueOnce(Response.json([{ address: a, label: "heist" }]))
    .mockResolvedValueOnce(Response.json([{ address: b, label: "scam" }]))
    .mockResolvedValueOnce(new Response("b".repeat(40)))
    .mockResolvedValueOnce(Response.json([{ address: b, label: "heist" }]))
    .mockRejectedValueOnce(new Error("tokens unavailable"));
  vi.stubGlobal("fetch", request);
  const handler = (await import("./deposit-screening")).default;
  async function read() {
    const req = new IncomingMessage(new Socket());
    req.method = "GET";
    const res = new ServerResponse(req);
    const end = vi.spyOn(res, "end").mockReturnValue(res);
    await handler(req, res);
    expect(res.statusCode).toBe(200);
    return JSON.parse(String(end.mock.calls[0][0]));
  }
  const original = await read();
  vi.setSystemTime(Date.now() + 2 * 86_400_000);
  expect(await read()).toEqual(original);
  expect(await read()).toEqual(original);
  expect(request).toHaveBeenCalledTimes(6);
});
