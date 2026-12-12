import { expect, it } from "vitest";
import { relayerOffers, relayerStatus } from "./relayer-availability";
import { testXWingKey } from "../test-support/xwing-key";

const expected = {
  chainId: 11155111,
  pool: "0x" + "12".repeat(20),
  submissionKey: testXWingKey("34"),
};
const info = {
  ...expected,
  chainId: "11155111",
  mode: "test-subsidy",
  transport: "private-queue",
  operations: ["deposit", "transfer"],
};

it("requires the exact current service identity before enabling gasless actions", () => {
  expect(relayerStatus(info, expected)).toBe("Reachable");
  expect(relayerStatus(info, { ...expected, submissionKey: undefined })).toBe(
    "Reload needed",
  );
  expect(
    relayerStatus({ ...info, submissionKey: testXWingKey("56") }, expected),
  ).toBe("Reload needed");
  for (const invalid of [
    null,
    { ...info, chainId: 1 },
    { ...info, pool: "0x" + "78".repeat(20) },
    { ...info, transport: undefined },
    { ...info, mode: "simulate" },
    { ...info, submissionKey: "0x" + "34".repeat(32) },
    { ...info, operations: [null] },
  ])
    expect(relayerStatus(invalid, expected)).toBe("Offline");
});

it("reads optional offers only as booleans, leaving unknown ones undefined", () => {
  expect(relayerOffers(info)).toEqual({
    sponsorsCancellations: false,
    transferEnvelopes: false,
  });
  expect(
    relayerOffers({
      ...info,
      sponsorsCancellations: false,
      transferEnvelopes: true,
    }),
  ).toEqual({ sponsorsCancellations: false, transferEnvelopes: true });
  expect(relayerOffers({ ...info, sponsorsCancellations: "yes" })).toEqual({
    sponsorsCancellations: false,
    transferEnvelopes: false,
  });
  expect(relayerOffers(null)).toEqual({
    sponsorsCancellations: false,
    transferEnvelopes: false,
  });
});
