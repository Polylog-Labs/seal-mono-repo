import { expect, it } from "vitest";
import { qrModulePixels } from "./qr-size";

it("draws whole device pixels per module at 280 CSS pixels or more, or the most that fits", () => {
  for (const [ratio, space, scale] of [
    [1, 420, 3],
    [2, 358, 5],
    [3, 358, 7],
    [2.625, 340, 6],
    [2, 300, 4],
    [1, 50, 1],
  ])
    expect(qrModulePixels(133, ratio, space), `${ratio} ${space}`).toBe(scale);
  expect((133 * qrModulePixels(133, 2, 358)) / 2).toBeGreaterThanOrEqual(280);
});
