import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GuardedRpcProvider } from "@seal-pool/sdk";
import {
  buildStatement,
  type PositionWallet,
  type StatementBuildStep,
} from "@seal-pool/sdk/stark";
import {
  buildWithHistory,
  statementFailure,
  type MadeStatement,
} from "./statements";
import type { Session } from "./types";

vi.mock("@seal-pool/sdk/stark", async (load) => ({
  ...(await load<typeof import("@seal-pool/sdk/stark")>()),
  buildStatement: vi.fn(),
}));

const build = vi.mocked(buildStatement);
const pruned = new Error(
  "No configured RPC passed chain, freshness and continuity checks",
  {
    cause: Object.assign(new Error("pruned history unavailable"), {
      code: 4444,
    }),
  },
);
const missing = new Error(
  "The RPC doesn’t have transaction 0x" + "ab".repeat(32),
);

function fixture() {
  const rpc = new GuardedRpcProvider(
    ["https://example.invalid", "https://other.invalid"],
    1,
    {
      checkpoint: { number: 1, hash: "0x" + "01".repeat(32) },
      maxHeadAgeSeconds: 300,
      maxHeadLagBlocks: 8,
      requestTimeoutMs: 8000,
    },
  );
  const wallet = { options: { rpc } } as unknown as PositionWallet;
  const session = { locked: false } as Session;
  const onProgress = vi.fn();
  return {
    session,
    rpc,
    onProgress,
    run: () => buildWithHistory(session, wallet, { onProgress }),
  };
}

function fail(stage: StatementBuildStep, cause: Error) {
  return async (
    ...[, options]: Parameters<typeof buildStatement>
  ): Promise<never> => {
    options?.onProgress?.(stage);
    throw cause;
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  build.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

it("recovers when all public RPCs miss a page once, then one misses a confirmed receipt", async () => {
  const { rpc, run, onProgress } = fixture();
  const complete = {} as MadeStatement;
  build
    .mockImplementationOnce(fail("chain", pruned))
    .mockImplementationOnce(fail("chain", missing))
    .mockImplementationOnce(async (_, options) => {
      options?.onProgress?.("proving", 1, 2);
      return complete;
    });
  const result = run();
  await vi.runAllTimersAsync();
  await expect(result).resolves.toBe(complete);
  expect(rpc.usingFallback).toBe(true);
  expect(onProgress).toHaveBeenLastCalledWith("proving", 1, 2);
  expect(build).toHaveBeenCalledTimes(3);
  rpc.destroy();
});

it("never exports an incomplete report for persistent gaps", async () => {
  const { rpc, run } = fixture();
  const gap = new Error("The RPC doesn’t have block 123");
  build.mockImplementation(fail("chain", gap));
  const result = expect(run()).rejects.toBe(gap);
  await vi.runAllTimersAsync();
  await result;
  expect(build).toHaveBeenCalledTimes(4);
  expect(statementFailure(gap, "chain")).toContain("another RPC");
  rpc.destroy();
});

it("stops retrying if the account locks", async () => {
  const { rpc, run, session } = fixture();
  build.mockImplementation(fail("chain", pruned));
  const result = expect(run()).rejects.toThrow("locked");
  await vi.advanceTimersByTimeAsync(200);
  session.locked = true;
  await vi.runAllTimersAsync();
  await result;
  expect(build).toHaveBeenCalledTimes(1);
  rpc.destroy();
});

it.each([
  [
    "chain",
    new Error("RPC does not match this deployment’s pinned chain history."),
  ],
  ["screening", pruned],
  ["proving", pruned],
] as const)(
  "does not repeat a permanent error or a later phase (%s)",
  async (stage, failure) => {
    const { rpc, run } = fixture();
    build.mockImplementation(fail(stage, failure));
    await expect(run()).rejects.toBe(failure);
    expect(build).toHaveBeenCalledTimes(1);
    expect(rpc.usingFallback).toBe(false);
    rpc.destroy();
  },
);

it("separates proof and history failures without printing provider details", () => {
  expect(statementFailure(pruned, "chain")).toContain("another RPC");
  expect(statementFailure(pruned, "proving")).toContain("this device");
  expect(statementFailure(missing, "chain")).not.toContain("0x");
  const details = new Error("key proof https://example.invalid/private");
  expect(statementFailure(details, "chain")).not.toContain("example.invalid");
});
