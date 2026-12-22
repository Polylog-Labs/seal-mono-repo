import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The page side of the memo worker (memo-open.ts) against a fake worker: whatever the worker does,
// the page answers with the same notes.

type Message = { id: number; secretKey: Uint8Array; memos: string[] };
class FakeWorker {
  static created: FakeWorker[] = [];
  static behave: (worker: FakeWorker, message: Message) => void;
  onmessage?: (event: { data: unknown }) => void;
  onerror?: (event: { preventDefault(): void }) => void;
  onmessageerror?: () => void;
  terminated = false;
  constructor() {
    FakeWorker.created.push(this);
  }
  postMessage(message: Message) {
    queueMicrotask(() => FakeWorker.behave(this, message));
  }
  terminate() {
    this.terminated = true;
  }
}
const sdk = vi.hoisted(() => ({
  openNoteMemo: vi.fn((_viewing, _chainId, _pool, memo: string) => `page ${memo}`),
}));
vi.mock("@seal-pool/sdk/stark", () => sdk);

const viewing = {
  publicKey: new Uint8Array([1]),
  secretKey: new Uint8Array([2]),
};
/** `openMemosOffThread` as a page that has just loaded has it. */
const load = async () => {
  vi.resetModules();
  const { openMemosOffThread } = await import("./memo-open");
  return (...memos: string[]) => openMemosOffThread(viewing, 1n, "0xa1", memos);
};

beforeEach(() => {
  FakeWorker.created = [];
  sdk.openNoteMemo.mockClear();
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("opens memos in one worker, which gets its own copy of the key", async () => {
  FakeWorker.behave = (worker, { id, memos, secretKey }) => {
    secretKey.fill(0);
    worker.onmessage?.({ data: { id, notes: memos.map((m) => `worker ${m}`) } });
  };
  const open = await load();
  expect(await open("a", "b")).toEqual(["worker a", "worker b"]);
  expect(await open("c")).toEqual(["worker c"]);
  expect(FakeWorker.created).toHaveLength(1);
  expect(sdk.openNoteMemo).not.toHaveBeenCalled();
  expect(viewing.secretKey).toEqual(new Uint8Array([2]));
});

it("opens a batch on the page when the worker refuses it, and keeps the worker", async () => {
  FakeWorker.behave = (worker, { id }) =>
    worker.onmessage?.({ data: { id, error: "bad memo" } });
  const open = await load();
  expect(await open("a")).toEqual(["page a"]);
  expect(await open("b")).toEqual(["page b"]);
  expect(FakeWorker.created).toHaveLength(1);
  expect(FakeWorker.created[0].terminated).toBe(false);
});

it("opens every waiting batch on the page when the worker fails, and starts no other", async () => {
  FakeWorker.behave = (worker, { memos }) => {
    if (memos[0] === "b") worker.onerror?.({ preventDefault() {} });
  };
  const open = await load();
  expect(await Promise.all([open("a"), open("b")])).toEqual([
    ["page a"],
    ["page b"],
  ]);
  expect(await open("c")).toEqual(["page c"]);
  expect(FakeWorker.created).toHaveLength(1);
  expect(FakeWorker.created[0].terminated).toBe(true);
});

it("opens memos on the page when the worker does not answer in time", async () => {
  vi.useFakeTimers();
  FakeWorker.behave = () => {};
  const open = await load();
  const notes = open("a");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await notes).toEqual(["page a"]);
  expect(FakeWorker.created[0].terminated).toBe(true);
  expect(await open("b")).toEqual(["page b"]);
  expect(FakeWorker.created).toHaveLength(1);
});

it("opens memos on the page where no worker starts", async () => {
  vi.stubGlobal("Worker", undefined);
  expect(await (await load())("a")).toEqual(["page a"]);
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        throw new Error("refused");
      }
    },
  );
  expect(await (await load())("a")).toEqual(["page a"]);
});
