// Wire compatibility with the published relayer fixtures, including the
// wallet client's quote, encrypted submission, and linked memo blobs.
import { readFileSync } from "node:fs";
import { ZeroAddress, ZeroHash } from "ethers";
import { describe, expect, it, vi } from "vitest";
import { coverMemo, memoHash, openNoteMemo, viewingKeyPair } from "./memo.js";
import {
  httpMemoStore,
  memoryMemoStore,
  readMemos,
  relayClient,
} from "./relay.js";
import {
  MAX_RELAY_JSON_BYTES,
  fromBase64,
  frameRelaySubmission,
  relayAad,
  relayEnqueue,
  relaySizeClass,
  relaySubmission,
  unframeRelaySubmission,
  type RelayEnvelope,
  type RelayItem,
  type RelayQuote,
  type RelaySubmission,
} from "./relayEnvelope.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { XWingKey } from "../xwing.js";
import { REPOSITORY } from "./testProver.js";

const WIRE = `${REPOSITORY}scripts/tests/fixtures/relayer-wire/hash-based/`;
const wire = (name: string) =>
  JSON.parse(readFileSync(`${WIRE}${name}.json`, "utf8"));
const b64 = (text: string) => Uint8Array.from(Buffer.from(text, "base64"));
const toHex = (bytes: Uint8Array) => `0x${Buffer.from(bytes).toString("hex")}`;

/** The proved actions of a wire vector, as the wallet would hand them to `relaySubmission`. */
function items(vector: {
  submission: RelaySubmission;
  attachments: string[];
}): RelayItem[] {
  return vector.submission.request.actions.map((action) => ({
    memo: toHex(b64(vector.attachments[action.memo])),
    // The published wire format omits wallet-local note files and calldata.
    proof: {
      method: action.kind === "consolidate" ? "consolidate" : "transact",
      proof: toHex(b64(vector.attachments[action.proof])),
      publicValues: action.pv,
      relayer: action.relayer,
      memoHash: action.memoHash,
      hint: action.hint,
      expiry: Number(action.expiry),
      ...(action.kind === "transact"
        ? {
            recipient: action.recipient,
            fee: action.fee,
            actionHash: action.actionHash,
          }
        : {}),
    } as unknown as RelayItem["proof"],
  }));
}

// Only the wire fixtures use this published test seed. The wallet must
// produce bytes the reference recipient can actually recover.
async function openTestFrame(quote: RelayQuote, envelope: RelayEnvelope) {
  const sealed = wire("submit-withdraw");
  const key = new XWingKey(
    Buffer.from(sealed.vector.submissionSeed.slice(2), "hex"),
    "submission",
  );
  try {
    const kem = Buffer.from(envelope.kemCiphertext.slice(2), "hex");
    const shared = await key.decapsulate(kem);
    if (!shared)
      throw new Error("The fixture recipient could not open the envelope");
    const symmetric = hkdf(
      sha256,
      shared,
      Buffer.concat([kem, key.publicKey]),
      new TextEncoder().encode("seal.xwing.relay-key"),
      32,
    );
    return chacha20poly1305(
      symmetric,
      Buffer.from(envelope.nonce.slice(2), "hex"),
      relayAad(quote.id, quote.chainId, quote.pool),
    ).decrypt(fromBase64(envelope.ciphertext));
  } finally {
    key.close();
  }
}

describe("the relayer's wire contract", () => {
  const names = [
    "withdraw",
    "pending-payment",
    "direct-payment",
    "consolidate",
  ];
  it("builds each submission vector, and frames it into its size class", () => {
    for (const name of names) {
      const vector = wire(`submission-${name}`);
      const built = relaySubmission(vector.submission.quote, items(vector));
      expect(JSON.stringify(built.submission)).toBe(
        JSON.stringify(vector.submission),
      );
      expect(built.attachments.map(toHex)).toEqual(
        vector.attachments.map((a: string) => toHex(b64(a))),
      );
      expect(relaySizeClass(vector.submission.quote.operation)).toBe(
        vector.class,
      );
      const frame = frameRelaySubmission(built.submission, built.attachments);
      expect(frame.length).toBe(vector.class);
      const back = unframeRelaySubmission(frame);
      expect(back.submission).toEqual(vector.submission);
      expect(back.attachments.map(toHex)).toEqual(built.attachments.map(toHex));
    }
  });
  it("refuses a proof bound to another relayer or expiry", () => {
    const vector = wire("submission-withdraw");
    const [item] = items(vector);
    const quote = { ...vector.submission.quote, deadline: "1" };
    expect(() => relaySubmission(quote, [item])).toThrow(/expiry/);
    expect(() =>
      relaySubmission({ ...vector.submission.quote, relayer: ZeroAddress }, [
        item,
      ]),
    ).toThrow(/relayer/);
  });
  it("seals frames the relayer opens: the sealed vector, and a fresh one", async () => {
    const sealed = wire("submit-withdraw");
    const { quote, envelope } = sealed.request.body;
    const plain = wire(sealed.vector.plaintext);
    expect(
      new TextDecoder().decode(relayAad(quote.id, quote.chainId, quote.pool)),
    ).toBe(sealed.vector.aad);
    const built = relaySubmission(quote, items(plain));
    const frame = frameRelaySubmission(built.submission, built.attachments);
    expect(toHex(await openTestFrame(quote, envelope))).toBe(toHex(frame));
    const fresh = relayEnqueue(quote, items(plain));
    expect(fresh.envelope).toMatchObject({ version: 4, suite: 2 });
    expect(toHex(await openTestFrame(quote, fresh.envelope))).toBe(
      toHex(frame),
    );
  });
  it("keeps a signed hash on the status until broadcast is acknowledged", async () => {
    const vector = wire("submission-withdraw");
    const { quote }: RelaySubmission = vector.submission;
    const item = items(vector)[0];
    const status = { state: "signed", transactionHash: ZeroHash };
    const relay = relayClient({
      url: "https://relay.example/",
      chainId: BigInt(quote.chainId),
      pool: quote.pool,
      fetch: async () => Response.json(status),
    }).relay(quote);
    const result = await relay.submit(quote.operation, item.proof, item.memo);
    expect(result?.transactionHash).toBeUndefined();
    expect(result?.status).toEqual(status);
  });
  it.each(names)(
    "submits the %s fixture through the client and opens the exact frame",
    async (name) => {
      const vector = wire(`submission-${name}`);
      const { quote }: RelaySubmission = vector.submission;
      const actions = items(vector);
      const status = { state: "broadcast", transactionHash: ZeroHash };
      const request = vi.fn(
        async (_url: RequestInfo | URL, _init?: RequestInit) =>
          Response.json(status),
      );
      const relay = relayClient({
        url: "https://relay.example/",
        chainId: BigInt(quote.chainId),
        pool: quote.pool,
        fetch: request,
        quoteTimeoutMs: 1,
      }).relay(quote);
      const item = actions.at(-1)!;
      const first = actions[0];
      let paying;
      if (quote.operation === "consolidate") {
        if (first.proof.method !== "transact")
          throw new Error("Missing fee proof");
        paying = { proof: first.proof, memo: first.memo };
      }
      const result = await relay.submit(
        quote.operation,
        item.proof,
        item.memo,
        paying,
      );
      expect(result).toEqual({
        status,
        transactionHash: status.transactionHash,
      });
      expect(request).toHaveBeenCalledTimes(1);
      const [url, init] = request.mock.calls[0];
      expect(String(url)).toBe("https://relay.example/relay/submit");
      expect(init?.method).toBe("POST");
      // The deadline on fee lookups must never abort a submission.
      expect(init?.signal).toBeUndefined();
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({ quote, envelope: expect.any(Object) });
      const frame = await openTestFrame(quote, body.envelope);
      expect(frame.length).toBe(quote.sizeClass);
      const decoded = unframeRelaySubmission(frame);
      expect(decoded.submission).toEqual(vector.submission);
      expect(decoded.attachments.map(toHex)).toEqual(
        vector.attachments.map((a: string) => toHex(b64(a))),
      );
    },
  );

  it("rejects a quote for a different operation before sending", async () => {
    const vector = wire("submission-withdraw");
    const { quote }: RelaySubmission = vector.submission;
    const request = vi.fn();
    const client = relayClient({
      url: "https://relay.example/",
      chainId: BigInt(quote.chainId),
      pool: quote.pool,
      fetch: request,
    });
    const [item] = items(vector);
    await expect(
      client.relay(quote).submit("convert", item.proof, item.memo),
    ).rejects.toThrow("The quote is for withdraw, not convert");
    expect(request).not.toHaveBeenCalled();
  });

  it("requires the fee proof before the consolidation and the exact memo length", () => {
    const vector = wire("submission-consolidate");
    const { quote }: RelaySubmission = vector.submission;
    const [fee, merge] = items(vector);
    expect(() => relaySubmission(quote, [merge, fee])).toThrow(
      "transact,consolidate",
    );
    expect(() => relaySubmission(quote, [merge])).toThrow(
      "transact,consolidate",
    );
    for (const memo of [fee.memo.slice(0, -2), fee.memo + "00"]) {
      expect(() => relaySubmission(quote, [{ ...fee, memo }, merge])).toThrow(
        "1,502-byte memo",
      );
    }
  });

  it("requires a conversion precommitment on conversions only", () => {
    const vector = wire("submission-withdraw");
    const { quote }: RelaySubmission = vector.submission;
    const [item] = items(vector);
    expect(() =>
      relaySubmission({ ...quote, operation: "convert" }, [item]),
    ).toThrow("Conversion precommitments");
    expect(() =>
      relaySubmission(quote, [{ ...item, conversionPrecommitment: ZeroHash }]),
    ).toThrow("Conversion precommitments");
  });

  it("distinguishes the metadata limit from the padded frame capacity", () => {
    const { submission }: { submission: RelaySubmission } = wire(
      "submission-withdraw",
    );
    const oversized = {
      ...submission,
      quote: {
        ...submission.quote,
        signature: "a".repeat(MAX_RELAY_JSON_BYTES),
      },
    };
    expect(() => frameRelaySubmission(oversized, [])).toThrow(
      "JSON is too large",
    );
    const capacity =
      submission.quote.sizeClass -
      4 -
      Buffer.byteLength(JSON.stringify(submission));
    const exact = frameRelaySubmission(submission, [new Uint8Array(capacity)]);
    expect(exact).toHaveLength(submission.quote.sizeClass);
    expect(() =>
      frameRelaySubmission(submission, [new Uint8Array(capacity + 1)]),
    ).toThrow("exceeds its size class");
  });
});

describe("memo storage", () => {
  it("keeps memos by their hash", async () => {
    const store = memoryMemoStore();
    const memo = toHex(b64(wire("memo-put").request.bodyBase64));
    await store.put(memo);
    expect(wire("memo-put").request.path).toBe(`/memos/${memoHash(memo)}`);
    expect(await store.get(memoHash(memo))).toBe(memo);
    expect(await store.get(ZeroHash)).toBeUndefined();
  });
  it("reads and writes memos over HTTP as octet streams", async () => {
    const memo = toHex(b64(wire("memo-get").bodyBase64));
    const calls: {
      method: string;
      path: string;
      type?: string;
      bytes?: number;
    }[] = [];
    const store = httpMemoStore("http://relayer.test", (async (
      url: string,
      init?: RequestInit,
    ) => {
      const path = new URL(url).pathname;
      calls.push({
        method: init?.method ?? "GET",
        path,
        type: new Headers(init?.headers).get("content-type") ?? undefined,
        bytes: (init?.body as Uint8Array | undefined)?.length,
      });
      if (init?.method === "PUT") return new Response("{}", { status: 201 });
      return new Response(b64(wire("memo-get").bodyBase64), { status: 200 });
    }) as typeof fetch);
    await store.put(memo);
    expect(await store.get(memoHash(memo))).toBe(memo);
    expect(calls[0]).toEqual({
      method: "PUT",
      path: wire("memo-put").request.path,
      type: "application/octet-stream",
      bytes: 1502,
    });
    expect(calls[1].path).toBe(wire("memo-get").request.path);
  });
  it("checks the full decoded body before returning a memo across chunks", async () => {
    const bytes = b64(wire("memo-get").bodyBase64);
    const memo = toHex(bytes);
    const store = httpMemoStore(
      "https://relayer.test",
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes.subarray(0, 93));
              controller.enqueue(bytes.subarray(93));
              controller.close();
            },
          }),
        ),
    );
    expect(await store.get(memoHash(memo))).toBe(memo);
  });

  it("stops reading at an extra byte even with a matching prefix and length header", async () => {
    const bytes = b64(wire("memo-get").bodyBase64);
    const cancel = vi.fn();
    const store = httpMemoStore(
      "https://relayer.test",
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.enqueue(new Uint8Array([42]));
            },
            cancel,
          }),
          { headers: { "content-length": String(bytes.length) } },
        ),
    );
    await expect(store.get(memoHash(bytes))).rejects.toThrow(
      "Oversized memo response",
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reports only invalid custom-store replies as failures, independent of decryption", async () => {
    const memo = toHex(b64(wire("memo-get").bodyBase64));
    const other = "0x" + "ab".repeat(1502);
    const replies = [undefined, other, "0xzz", memo];
    const failures: number[] = [];
    const result = await readMemos(
      { get: async () => replies.shift(), put: async () => {} },
      Array(4).fill(memoHash(memo)),
      1,
      (index) => failures.push(index),
    );
    expect(result).toEqual([undefined, undefined, undefined, memo]);
    expect(failures).toEqual([1, 2]);
  });

  it("rejects invalid hex and trailing half bytes before a memo upload", async () => {
    const request = vi.fn<typeof fetch>();
    const store = httpMemoStore("https://relayer.test", request);
    const memo = toHex(b64(wire("memo-get").bodyBase64));
    await expect(store.put(memo + "a")).rejects.toThrow();
    await expect(store.put(memo.slice(0, -1) + "x")).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("reads memos side by side, in order, and a missing one is absent", async () => {
    const memo = "0x" + "ab".repeat(1502);
    const held = memoHash(memo);
    const missing = (i: number) => "0x" + i.toString(16).padStart(64, "0");
    const failing = "0x" + "f00d".padStart(64, "0");
    let open = 0;
    let most = 0;
    const paths: string[] = [];
    const store = httpMemoStore("http://relayer.test", (async (url: string) => {
      const path = new URL(url).pathname;
      paths.push(path);
      open++;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 5));
      open--;
      if (path === `/memos/${held}`)
        return new Response(Buffer.from(memo.slice(2), "hex"));
      if (path === `/memos/${failing}`)
        return new Response("{}", { status: 503 });
      return new Response('{"error":"Memo not found"}', { status: 404 });
    }) as typeof fetch);
    const hashes = [
      ...Array.from({ length: 20 }, (_, i) => missing(i + 1)),
      held,
      failing,
    ];
    const memos = await readMemos(store, hashes, 8);
    expect(most).toBe(8);
    expect(paths).toHaveLength(hashes.length);
    expect(memos.slice(0, 20).every((m) => m === undefined)).toBe(true);
    expect(memos[20]).toBe(memo);
    // A failed read counts as absent, as the scan has always treated it.
    expect(memos[21]).toBeUndefined();
    expect(await readMemos(store, [], 8)).toEqual([]);
  });
  it("a cover memo is a memo no one reads a note from", () => {
    const viewing = viewingKeyPair(new Uint8Array(32).fill(3));
    const memo = coverMemo(viewing.publicKey);
    expect((memo.length - 2) / 2).toBe(1502);
    expect(openNoteMemo(viewing, 1n, ZeroAddress, memo)).toBeUndefined();
  });
});
