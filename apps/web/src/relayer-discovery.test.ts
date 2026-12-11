import { expect, it } from "vitest";
import { keepDiscovering } from "./Bootstrap";
import type { Config } from "./types";
import { testXWingKey } from "../test-support/xwing-key";

const chosen = {
  relayerTransport: "private-queue",
  relayerDiscoverKey: true,
} as unknown as Config;
const key = testXWingKey("85");

it("asks a relayer that was restarting again until it answers with its key", async () => {
  const answers = [chosen, chosen, { ...chosen, relayerSubmissionKey: key }];
  const found: Config[] = [];
  const pauses: number[] = [];
  await keepDiscovering(
    chosen,
    () => true,
    (ready) => found.push(ready),
    async () => answers.shift()!,
    async (ms) => void pauses.push(ms),
  );
  expect(pauses).toEqual([5_000, 10_000]);
  expect(found.at(-1)?.relayerSubmissionKey).toBe(key);
});

it("stops once another network is chosen, and never asks for a key it already has", async () => {
  let asks = 0;
  let current = true;
  await keepDiscovering(
    chosen,
    () => current,
    () => {},
    async () => {
      asks++;
      current = false;
      return chosen;
    },
    async () => {},
  );
  expect(asks).toBe(1);
  asks = 0;
  await keepDiscovering(
    { ...chosen, relayerSubmissionKey: key },
    () => true,
    () => {},
    async (config) => {
      asks++;
      return config;
    },
    async () => {},
  );
  expect(asks).toBe(1);
});
