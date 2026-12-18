import { expect, it, vi } from "vitest";
import type { Intent } from "@seal-pool/sdk/stark";
import { hubRefused, resumeOrders, unsentOrders } from "./order-resume";

const intent = (n: number) =>
  ({ terms: { nonce: n }, proof: "0x01" }) as unknown as Intent;
const row = (
  id: string,
  status: string,
  extra: { published?: boolean; intent?: Intent } = {},
) => ({ id, status, intent: intent(Number(id)), ...extra });

it("lists only proved, open orders no hub accepted yet, records older than the mark included", () => {
  const rows = [
    row("0x1", "open"), // saved before the mark existed, or cut off before the hub answered
    row("0x2", "open", { published: true }),
    row("0x3", "prepared", { intent: undefined }), // never proved: never sent
    row("0x4", "expired"),
    row("0x5", "filled"),
    row("0x6", "withdrawn"),
    // Filled, then reorganised out: its proof is gone, so there is nothing to send.
    row("0x7", "open", { intent: { ...intent(7), proof: "0x" } }),
  ];
  expect(unsentOrders(rows).map((r) => r.id)).toEqual(["0x1"]);
});

it("sends a cut-off order again, marks it, and marks one the hub lists without sending it", async () => {
  const publish = vi.fn(async () => ({}));
  const published = vi.fn(async (_id: string) => {});
  const { sent, refused } = await resumeOrders({
    rows: [
      row("0xAA", "open"),
      row("0xbb", "open"),
      row("0xcc", "open", { published: true }),
    ],
    listed: new Set(["0xaa"]),
    publish,
    published,
  });
  expect(sent).toEqual(["0xAA", "0xbb"]);
  expect(refused.size).toBe(0);
  // The listed one costs no request; the other is sent with its saved proof.
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledWith(intent(187));
  expect(published.mock.calls.map(([id]) => id)).toEqual(["0xAA", "0xbb"]);
});

it("keeps a refused order unmarked, with why, and tries each order once a session", async () => {
  // The hub answered: these funds back another order it lists (`publishIntent` wraps the code).
  const refusal = Object.assign(new Error("These funds back an order…"), {
    cause: Object.assign(new Error("Order hub 409"), {
      status: 409,
      code: "inputs_reserved",
    }),
  });
  const offline = new TypeError("Failed to fetch");
  const publish = vi.fn(async (value: Intent) => {
    const nonce = (value.terms as unknown as { nonce: number }).nonce;
    if (nonce === 1) throw refusal;
    if (nonce === 3) throw offline;
    return {};
  });
  const published = vi.fn(async (_id: string) => {});
  const rows = [row("0x1", "open"), row("0x2", "open"), row("0x3", "open")];
  const first = await resumeOrders({ rows, publish, published });
  expect(first.sent).toEqual(["0x2"]);
  expect([...first.refused]).toEqual([["0x1", refusal]]);
  // Not answered: it may well be listed, so it is neither marked nor called unsent.
  expect(first.unreachable).toEqual(["0x3"]);
  expect(published.mock.calls.map(([id]) => id)).toEqual(["0x2"]);
  publish.mockClear();
  const again = await resumeOrders({
    rows,
    skip: new Set(["0x1", "0x2"]),
    publish,
    published,
  });
  expect(again.sent).toEqual([]);
  // Only the one the hub couldn't be asked about is tried again.
  expect(publish).toHaveBeenCalledTimes(1);
});

it("tells a hub's refusal from no answer", () => {
  expect(hubRefused(Object.assign(new Error(), { status: 422 }))).toBe(true);
  expect(hubRefused(new Error("x", { cause: { status: 409 } }))).toBe(true);
  for (const status of [408, 429, 500, 503])
    expect(hubRefused(Object.assign(new Error(), { status }))).toBe(false);
  expect(hubRefused(new TypeError("Failed to fetch"))).toBe(false);
  expect(hubRefused(undefined)).toBe(false);
});
