import { expect, it } from "vitest";
import info from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json";
import unknown from "../../../scripts/tests/fixtures/relayer-wire/hash-based/status-unknown.json";
import { readRelayerInfo } from "./relayer-pool";
import { readIntentStatus } from "./intent-status";
import type { Config } from "./types";

it("reads the Rust relayer's advertised operations and checks the pool and pinned key", async () => {
  const config = { chainId: Number(info.body.chainId), pool: info.body.pool } as Config;
  const endpoint = {url: "https://relay.example", source: "deployment" as const, pinnedKey: info.body.submissionKey};
  const request = async () => Response.json(info.body);
  const verified = await readRelayerInfo(config, endpoint, { request });
  expect(verified.stack).toBe("hash-based");
  expect(verified.operations).toEqual(info.body.operations);
  await expect(readRelayerInfo({ ...config, chainId: 1 }, endpoint, { request })).rejects.toThrow();
});

it("does not treat an unknown submission as confirmed", () => {
  expect(readIntentStatus(unknown.body)?.stage).not.toBe("confirmed");
});
