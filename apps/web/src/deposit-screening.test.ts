import { afterEach, expect, it, vi } from "vitest";
import { depositAddressCheck } from "./deposit-screening";
const listed = "0x" + "ab".repeat(20);
const clear = "0x" + "01".repeat(20);
const day = 86_400_000;
const payload = (addresses: string[], checkedAt = Date.now()) =>
  Response.json({ revision: "a".repeat(40), checkedAt, addresses });
afterEach(() => vi.useRealTimers());

it("keeps screening from the previous set during refresh failures and applies additions and removals on recovery", async () => {
  vi.useFakeTimers();
  const request = vi
    .fn()
    .mockImplementationOnce(() => payload([listed]))
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(() => payload([]))
    .mockImplementationOnce(() => payload([clear]));
  const check = depositAddressCheck(true, request);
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
  const check = depositAddressCheck(true, request);
  await expect(check(listed)).rejects.toThrow("temporarily unavailable");
  await expect(check(clear)).rejects.toThrow("temporarily unavailable");
  expect(request).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 60_000);
  await expect(check(listed)).rejects.toThrow("screening list");
  await check(clear);
  expect(request).toHaveBeenCalledTimes(2);
});

it("a failed lookup does not skip address validation", async () => {
  const check = depositAddressCheck(
    true,
    vi.fn().mockRejectedValue(new Error("offline")),
  );
  await expect(check("truncated")).rejects.toThrow("Invalid deposit address");
});

it("works offline when the deployment disables screening", async () => {
  const request = vi.fn();
  await depositAddressCheck(false, request)(listed);
  expect(request).not.toHaveBeenCalled();
});
