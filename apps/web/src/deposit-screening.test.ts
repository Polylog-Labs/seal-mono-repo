import { afterEach, expect, it, vi } from "vitest";
import { createDepositScreening } from "./deposit-screening";

const listed = "0x" + "ab".repeat(20);
const clear = "0x" + "01".repeat(20);
const day = 86_400_000;
const payload = (addresses: string[], checkedAt = Date.now()) =>
  Response.json({ revision: "a".repeat(40), checkedAt, addresses });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps screening from the previous set during refresh failures and applies additions and removals on recovery", async () => {
  vi.useFakeTimers();
  const request = vi
    .fn()
    .mockImplementationOnce(() => payload([listed]))
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(() => payload([]))
    .mockImplementationOnce(() => payload([clear]));
  const { checkDepositAddresses: check } = createDepositScreening(true, request);
  await Promise.all([
    check(clear),
    expect(check("0x" + "AB".repeat(20))).rejects.toThrow("screening list"),
  ]);
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toBe("/api/deposit-screening");

  // Both network failure and a malformed replacement leave the cached list active.
  vi.setSystemTime(Date.now() + 3 * day);
  for (let i = 0; i < 2; i++) {
    await check(clear);
    await vi.advanceTimersByTimeAsync(0);
    await expect(check(listed)).rejects.toThrow("screening list");
    expect(request).toHaveBeenCalledTimes(i + 2);
    vi.setSystemTime(Date.now() + 60_000);
  }
  await expect(check(clear)).rejects.toThrow("screening list");
  await check(listed);
  await expect(check(clear)).rejects.toThrow("screening list");
  expect(request).toHaveBeenCalledTimes(4);
});

it("blocks reviews without a list, then retries and screens once data arrives", async () => {
  vi.useFakeTimers();
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockImplementationOnce(() => payload([listed], Date.now() - 2 * day));
  const { checkDepositAddresses: check } = createDepositScreening(true, request);
  await expect(check(listed)).rejects.toThrow("temporarily unavailable");
  await expect(check(clear)).rejects.toThrow("temporarily unavailable");
  expect(request).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 60_000);
  await expect(check(listed)).rejects.toThrow("screening list");
  await check(clear);
  expect(request).toHaveBeenCalledTimes(2);
});

it("a failed lookup does not skip address validation", async () => {
  const { checkDepositAddresses: check } = createDepositScreening(
    true,
    vi.fn().mockRejectedValue(new Error("offline")),
  );
  await expect(check("truncated")).rejects.toThrow("Invalid deposit address");
});

it("never requests a list for deposits or statements when disabled", async () => {
  const request = vi.fn<typeof fetch>(async () => payload([listed]));
  const { checkDepositAddresses, statementScreening } =
    createDepositScreening(false, request);
  await checkDepositAddresses(listed);
  expect(statementScreening).toBeUndefined();
  expect(request).not.toHaveBeenCalled();
});

it("uses the same complete public list for deposits and statements without sending the funding address", async () => {
  const checkedAt = Date.now() - 2 * day;
  const request = vi.fn<typeof fetch>(async () => payload([listed], checkedAt));
  const { checkDepositAddresses: check, statementScreening } =
    createDepositScreening(true, request);
  const list = await statementScreening?.();
  expect(list?.revision).toBe("a".repeat(40));
  expect(list?.checkedAt).toBe(checkedAt);
  expect(list?.isListed("0x" + "AB".repeat(20))).toBe(true);
  expect(list?.isListed(clear)).toBe(false);
  await expect(check(listed)).rejects.toThrow("on the deposit screening list");
  await check(clear);
  expect(request).toHaveBeenCalledTimes(2);
  for (const call of request.mock.calls)
    expect(call).toEqual([
      "/api/deposit-screening",
      { signal: expect.any(AbortSignal) },
    ]);
});

it.each([
  ["missing addresses", { addresses: null }],
  ["empty list", { addresses: [] }],
  ["malformed address", { addresses: [listed, "invalid"] }],
  ["malformed revision", { revision: "abc" }],
  ["non-string revision", { revision: ["a".repeat(40)] }],
  ["zero timestamp", { checkedAt: 0 }],
  ["fractional timestamp", { checkedAt: 0.5 }],
  ["future timestamp", { checkedAt: 1_800_000_060_001 }],
] as const)(
  "treats the list as unavailable for deposits and statements (%s)",
  async (_, fields) => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const request = async () =>
      Response.json({
        revision: "a".repeat(40),
        checkedAt: Date.now(),
        addresses: [listed],
        ...fields,
      });
    const { checkDepositAddresses, statementScreening } =
      createDepositScreening(true, request);
    await expect(statementScreening?.()).resolves.toBeUndefined();
    await expect(checkDepositAddresses(clear)).rejects.toThrow(
      "temporarily unavailable",
    );
  },
);

it("returns no list for a statement when screening is unavailable", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockRejectedValueOnce(new Error("offline"));
  const { statementScreening } = createDepositScreening(true, request);
  for (let i = 0; i < 3; i++)
    await expect(statementScreening?.()).resolves.toBeUndefined();
});

it("keeps a newer cached list when a refresh returns an older snapshot", async () => {
  vi.useFakeTimers();
  const now = Date.now();
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(payload([listed], now))
    .mockResolvedValueOnce(payload([clear], now - 1));
  vi.stubGlobal("fetch", request);
  const { checkDepositAddresses: check } = createDepositScreening(true);
  await check(clear);
  vi.setSystemTime(now + day);
  await expect(check(listed)).rejects.toThrow("on the deposit screening list");
  await check(clear);
  expect(request).toHaveBeenCalledTimes(2);
});
