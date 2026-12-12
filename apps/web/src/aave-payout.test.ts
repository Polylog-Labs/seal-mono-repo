import { expect, it } from "vitest";
import { preferEarning } from "./aave-payout";

const idle = { mode: "idle" } as const;
const aave = { mode: "aave" } as const;
it("starts a withdrawal from the Aave position whenever it holds some", () => {
    // Held positions come largest first.
    expect(preferEarning([idle, aave])).toBe(aave);
    expect(preferEarning([aave, idle])).toBe(aave);
    expect(preferEarning([idle])).toBe(idle);
    expect(preferEarning([])).toBeUndefined();
  });
