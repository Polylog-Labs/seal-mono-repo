import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARRIVAL_BURST_MS,
  ArrivalChime,
  HELD_CHIME_MS,
  OrderFillChime,
  playArrivalSound,
} from "./payment-sounds";

function chime({ enabled = true, ready = true } = {}) {
  const io = {
    on: enabled,
    allowed: ready,
    at: 0,
    play: vi.fn(),
  };
  const rule = new ArrivalChime({
    enabled: () => io.on,
    ready: () => io.allowed,
    play: io.play,
    now: () => io.at,
  });
  return { io, rule };
}

describe("the chime for payments that arrive by themselves", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("stays silent with payment sounds off, now and at the next tap", () => {
    const { io, rule } = chime({ enabled: false });
    expect(rule.ring()).toBe("off");
    io.allowed = false;
    expect(rule.ring()).toBe("off");
    io.on = true;
    rule.release();
    expect(io.play).not.toHaveBeenCalled();
    // The app's own chime reads the setting.
    const saved = new Map([["seal:payment-sounds", "off"]]);
    vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) });
    expect(playArrivalSound()).toBe("off");
  });

  it("chimes once per burst of payments", () => {
    const { io, rule } = chime();
    expect(rule.ring()).toBe("played");
    io.at = 1_000;
    expect(rule.ring()).toBe("burst");
    io.at = ARRIVAL_BURST_MS - 1;
    expect(rule.ring()).toBe("burst");
    expect(io.play).toHaveBeenCalledTimes(1);
    // Payments a while later are a burst of their own.
    io.at = 1_000 + ARRIVAL_BURST_MS;
    expect(rule.ring()).toBe("played");
    expect(io.play).toHaveBeenCalledTimes(2);
  });

  it("holds one chime, never a queue, while the browser keeps audio off until a tap", () => {
    const { io, rule } = chime({ ready: false });
    expect(rule.ring()).toBe("held");
    io.at = 1_000;
    expect(rule.ring()).toBe("burst");
    io.at = ARRIVAL_BURST_MS + 2_000;
    expect(rule.ring()).toBe("held");
    expect(io.play).not.toHaveBeenCalled();
    // The first tap plays it, once; the taps after it play nothing.
    io.allowed = true;
    rule.release();
    rule.release();
    expect(io.play).toHaveBeenCalledTimes(1);
  });

  it("drops a held chime the owner would no longer connect to a payment", () => {
    const { io, rule } = chime({ ready: false });
    rule.ring();
    io.at = HELD_CHIME_MS;
    rule.release();
    expect(io.play).not.toHaveBeenCalled();
  });
});

describe("order fill notifications", () => {
  it("stays silent for history, then plays once for a new fill even when the spend arrives first", () => {
    const chime = new OrderFillChime();
    const filled = { id: "0xAB", status: "filled" } as const;
    expect(chime.update([filled])).toBe(false);
    expect(chime.update([{ id: "0xab", status: "open" }])).toBe(false);
    expect(chime.update([{ id: "0xab", status: "withdrawn" }])).toBe(false);
    expect(chime.update([filled])).toBe(true);
    expect(chime.update([filled])).toBe(false);
  });

  it("handles an immediate swap fill and clears cancelled or expired orders", () => {
    const chime = new OrderFillChime();
    for (const id of ["a", "b", "c"]) chime.published(id);
    expect(
      chime.update([
        { id: "a", status: "expired" },
        { id: "b", status: "cancelled" },
      ]),
    ).toBe(false);
    const fill = {
      id: "c",
      status: "withdrawn",
      fill: { credit: 1n },
    } as const;
    expect(chime.update([fill])).toBe(true);
    expect(chime.update([fill])).toBe(false);
  });
});
