import { afterEach, expect, it, vi } from "vitest";
import { id } from "ethers";
import {
  marketClient,
  rfqTakerLeg,
  intentFromWire,
} from "@seal-pool/sdk/stark";
import { loadNodeProver } from "../../../seal-pool/packages/sdk/src/stark/testProver";
import quoteFixture from "../../../scripts/tests/fixtures/relayer-wire/hash-based/rfq-quote.json";
import bookFixture from "../../../scripts/tests/fixtures/relayer-wire/hash-based/intent-book.json";
import postFixture from "../../../scripts/tests/fixtures/relayer-wire/hash-based/intent-submit.json";
import { checkHostedQuote, confirmedTrade, finishRfqTrade } from "./hosted-rfq";
import { publishSealIntent, readSealBook } from "./seal-market";
import type { Config } from "./types";

afterEach(() => vi.unstubAllGlobals());
const url = "https://relay.example";
const book = bookFixture.body;
const config = {
  chainId: Number(book.chainId),
  relayerUrl: url,
  sealPool: { intentAdapter: book.adapter },
} as Config;

it("builds the taker's leg from the Rust quote and the wallet's own receive request", async () => {
  const wire = quoteFixture.request.body;
  const client = marketClient({
    url,
    fetch: async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toEqual(wire);
      return Response.json(quoteFixture.body);
    },
  });
  const quote = await client.rfqQuote({
    ...wire,
    sellShares: BigInt(wire.sellShares),
  });
  expect(rfqTakerLeg(quote).receive.precommitment).toBe(
    wire.takerPrecommitment,
  );
  const ask = {
    maker: quote.maker,
    adapter: quote.adapter,
    chainId: BigInt(quote.chainId),
    sellShares: BigInt(wire.sellShares),
    buyPosition: wire.buyPosition,
    sellPosition: wire.sellPosition,
    receive: wire.takerPrecommitment,
  };
  const helpers = await loadNodeProver();
  const now = Number(quote.validUntil) - 20;
  checkHostedQuote(quote, ask, helpers, now);
  for (const change of [
    { chainId: "1" },
    { buyShares: "1" },
    { takerNote: quote.makerNote },
    { nonce: quote.takerNote },
    { sellPosition: quote.buyPosition },
    { deadline: String(now + 601) },
    { validUntil: String(now) },
  ])
    expect(() =>
      checkHostedQuote({ ...quote, ...change }, ask, helpers, now),
    ).toThrow();
});

it("requires the configured adapter to emit the reviewed trade in a successful receipt", () => {
  const { adapter, tradeHash, takerNote } = quoteFixture.body;
  const log = {
    address: adapter,
    topics: [id("RfqSettled(bytes32,bytes32,bytes32)"), tradeHash],
  };
  expect(confirmedTrade({ status: 1, logs: [log] }, adapter, tradeHash)).toBe(
    true,
  );
  expect(confirmedTrade({ status: 0, logs: [log] }, adapter, tradeHash)).toBe(
    false,
  );
  expect(
    confirmedTrade({ status: 1, logs: [log] }, book.adapter, tradeHash),
  ).toBe(false);
  expect(confirmedTrade({ status: 1, logs: [log] }, adapter, takerNote)).toBe(
    false,
  );
});

it("keeps confirmed settlement even if the account cannot sync", async () => {
  const { adapter, tradeHash } = quoteFixture.body;
  const receipt = {
    status: 1,
    logs: [
      {
        address: adapter,
        topics: [id("RfqSettled(bytes32,bytes32,bytes32)"), tradeHash],
      },
    ],
  };
  const sync = vi
    .fn()
    .mockRejectedValueOnce(new Error("RPC unavailable"))
    .mockResolvedValueOnce(undefined);
  for (const balancePending of [true, false]) {
    await expect(
      finishRfqTrade(receipt, adapter, tradeHash, sync),
    ).resolves.toEqual({ tradeHash, balancePending });
  }
  expect(sync).toHaveBeenCalledTimes(2);
  for (const missing of [
    null,
    { ...receipt, status: 0 },
    { status: 1, logs: [] },
  ]) {
    await expect(
      finishRfqTrade(missing, adapter, tradeHash, sync),
    ).rejects.toThrow("The pool has not confirmed");
  }
  expect(sync).toHaveBeenCalledTimes(2);
});

it("recovers orders beyond an empty filtered page and validates the venue on every page", async () => {
  const responses = [
    { ...book, intents: [], next: "1" },
    {
      ...book,
      intents: book.intents.map((row) => ({ ...row, sequence: "2" })),
      next: "2",
    },
    { ...book, intents: [], next: "2" },
  ];
  const fetch = vi.fn(async () => Response.json(responses.shift()));
  vi.stubGlobal("fetch", fetch);
  expect((await readSealBook(config)).map(({ id }) => ({ id }))).toEqual(
    book.intents.map(({ id }) => ({ id })),
  );
  expect(fetch).toHaveBeenCalledTimes(3);
  vi.stubGlobal("fetch", async () => Response.json({ ...book, chainId: "1" }));
  await expect(readSealBook(config)).rejects.toThrow(/different order book/);
});

it("sends the SDK wire intent and checks the hash acknowledged by the hub", async () => {
  const intent = intentFromWire(postFixture.request.body);
  let acknowledged = postFixture.body.id;
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    if (!init?.body) return Response.json(book);
    expect(JSON.parse(String(init.body))).toEqual(postFixture.request.body);
    return Response.json({ ...postFixture.body, id: acknowledged });
  });
  await publishSealIntent(config, intent);
  acknowledged = quoteFixture.body.tradeHash;
  await expect(publishSealIntent(config, intent)).rejects.toThrow(
    /acknowledge/,
  );
});
