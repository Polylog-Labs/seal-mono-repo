import { afterEach, describe, expect, it } from "vitest";
import {
  memoryMemoStore,
  RelayerError,
  type MemoStore,
  type PositionActionRelay,
} from "@seal-pool/sdk/stark";
import { deliverMemo } from "./payment-delivery";
import {
  advanceAction,
  readActionProgress,
  relayStatus,
  setActionProgress,
  startActionProgress,
} from "./action-progress";
import { readIntentStatus } from "./intent-status";
import {
  followedRelay,
  RELAYER_UNREACHABLE_STEP,
  submissionUnreachable,
} from "./seal-wallet";
import { RelayerDownError } from "./errors";

const MEMO = `0x${"07".repeat(1502)}`;
const HASH = `0x${"ab".repeat(32)}`;
const ID = "cd".repeat(32);
const noWait = () => Promise.resolve();

afterEach(() => setActionProgress(undefined));

describe("delivering a payment's message", () => {
  it("finds the message the relayer stored", async () => {
    const store = memoryMemoStore();
    await store.put(MEMO);
    const reads: string[] = [];
    const watched: MemoStore = {
      get: (hash) => {
        reads.push(hash);
        return store.get(hash);
      },
      put: () => Promise.reject(new Error("not needed")),
    };
    expect(await deliverMemo(watched, MEMO, { wait: noWait })).toBe("relayer");
    expect(reads).toHaveLength(1);
  });

  it("reads again while the relayer stores it", async () => {
    const store = memoryMemoStore();
    let reads = 0;
    const late: MemoStore = {
      get: async (hash) => {
        if (++reads === 3) await store.put(MEMO);
        return store.get(hash);
      },
      put: store.put,
    };
    expect(await deliverMemo(late, MEMO, { wait: noWait })).toBe("relayer");
    expect(reads).toBe(3);
  });

  it("uploads it from this device when the store still lacks it", async () => {
    const store = memoryMemoStore();
    const failing: MemoStore = {
      get: () => Promise.reject(new Error("Memo store: 503")),
      put: store.put,
    };
    expect(await deliverMemo(failing, MEMO, { reads: 3, wait: noWait })).toBe(
      "uploaded",
    );
    expect(store.size()).toBe(1);
  });

  it("says it is missing when neither works, or there is no store", async () => {
    const down: MemoStore = {
      get: () => Promise.reject(new TypeError("Failed to fetch")),
      put: () => Promise.reject(new TypeError("Failed to fetch")),
    };
    expect(await deliverMemo(down, MEMO, { reads: 2, wait: noWait })).toBe(
      "missing",
    );
    expect(await deliverMemo(undefined, MEMO)).toBe("missing");
  });
});

describe("a relayed submission on the action's steps", () => {
  const relay = (
    submit: PositionActionRelay["submit"],
  ): PositionActionRelay => ({
    executor: "0x4edcf54d9bcf0f74c24745ecd3c9e8508b725a56",
    deadline: 1_000n,
    submit,
  });
  const started = () =>
    setActionProgress(
      advanceAction(
        startActionProgress({
          method: "relayer",
          chainId: 11155111,
          delivery: true,
          relayerUrl: "https://intent.sealpool.app",
        }),
        "proving",
      ),
    );
  const submit = (followed: PositionActionRelay) =>
    followed.submit("transfer", {} as never, MEMO);

  it("marks sending, then the relayer's acceptance with its status id and message", async () => {
    started();
    let during: string | undefined;
    const followed = followedRelay(
      relay(async () => {
        during = readActionProgress()?.stage;
        return { transactionHash: HASH };
      }),
      ID,
    );
    expect(await submit(followed)).toEqual({ transactionHash: HASH });
    expect(during).toBe("sending");
    expect(readActionProgress()).toMatchObject({
      stage: "broadcast",
      statusId: ID,
      transactionHash: HASH,
      memo: MEMO,
    });
  });

  it("waits for broadcast before showing a saved transaction as sent", async () => {
    started();
    const signed = { state: "signed", transactionHash: HASH };
    await submit(
      followedRelay(
        relay(async () => ({
          status: signed,
          transactionHash: HASH,
        })),
        ID,
      ),
    );
    const accepted = readActionProgress()!;
    expect(accepted).toMatchObject({ stage: "queued", statusId: ID });
    expect(accepted.transactionHash).toBeUndefined();
    const waiting = relayStatus(accepted, readIntentStatus(signed));
    expect(waiting.stage).toBe("queued");
    expect(waiting.transactionHash).toBeUndefined();
    expect(
      relayStatus(waiting, readIntentStatus({ ...signed, state: "broadcast" })),
    ).toMatchObject({ stage: "broadcast", transactionHash: HASH });
  });

  it("explains the hold and deadline when admission could not be confirmed", async () => {
    started();
    const request = followedRelay(
      relay(() =>
        Promise.reject(new RelayerError(503, "admission_unavailable")),
      ),
      ID,
    );
    await expect(submit(request)).rejects.toThrow("proof expires at");
    expect(readActionProgress()).toMatchObject({
      stage: "sending",
      failed: { pending: true, text: expect.stringContaining("stay pending") },
    });
  });

  it("stops at the relayer step, in the relayer's words, when it can't be reached", async () => {
    started();
    const followed = followedRelay(
      relay(() => Promise.reject(new TypeError("Failed to fetch"))),
      ID,
    );
    await expect(submit(followed)).rejects.toBeInstanceOf(RelayerDownError);
    expect(readActionProgress()).toMatchObject({
      stage: "sending",
      failed: { text: RELAYER_UNREACHABLE_STEP },
    });
  });

  it("keeps the relayer's own reason when it refuses the submission", async () => {
    started();
    const refusal = new Error("The quote has expired");
    const followed = followedRelay(
      relay(() => Promise.reject(refusal)),
      ID,
    );
    await expect(submit(followed)).rejects.toBe(refusal);
    expect(readActionProgress()?.failed?.text).toBe("The quote has expired");
  });

  it("says a refused proof could still settle, and leaves a stale root to the wallet", async () => {
    const refused = (reason?: string) =>
      submit(
        followedRelay(
          relay(() =>
            Promise.reject(new RelayerError(422, "simulation_failed", reason)),
          ),
          ID,
        ),
      );
    await expect(refused()).rejects.toThrow("could still settle it");
    await expect(refused("UnknownRoot")).rejects.toBeInstanceOf(RelayerError);
  });

  it("counts a gateway's 502, 503 and 504 as no answer", () => {
    for (const status of [502, 503, 504])
      expect(submissionUnreachable(new Error(`Relayer: ${status}`))).toBe(true);
    expect(submissionUnreachable(new Error("Relayer: 400"))).toBe(false);
  });
});
