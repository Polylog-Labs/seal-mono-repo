import { readFileSync } from "node:fs";
import { getAddress } from "ethers";
import { expect, it, vi } from "vitest";
import { REPOSITORY } from "./testProver.js";
import { intentFromWire, type WireIntent } from "./intent.js";
import type { DepositRequest } from "./deposit.js";
import type { DepositTerms } from "./depositAddress.js";
import { marketClient, rfqTakerLeg, swapIntent } from "./market.js";

const answering = (status: number, body: string) =>
  marketClient({
    url: "https://relayer.example.test",
    fetch: async () => new Response(body, { status }),
  });

it("names the status when a failed answer carries no reason", async () => {
  for (const body of ["", "{}", "not json"])
    await expect(answering(404, body).rfqMakers()).rejects.toThrow(
      "Relayer: 404",
    );
});

it("joins the relayer's error and reason when it gives them", async () => {
  await expect(
    answering(
      409,
      JSON.stringify({ error: "quote_expired", reason: "past deadline" }),
    ).rfqMakers(),
  ).rejects.toThrow("quote_expired: past deadline");
});

interface Exchange<T> {
  request: { method: string; path: string; body: T };
  status: number;
  body: unknown;
}

// Use the repository's wire vectors as the server. Check the entire request
// before exposing the response, including relay paths behind a proxy.
function exchange<T = undefined>(name: string): Exchange<T> {
  const source = REPOSITORY + "scripts/tests/fixtures/relayer-wire/hash-based/";
  return JSON.parse(readFileSync(source + name + ".json", "utf8"));
}

function replay(...steps: Exchange<unknown>[]) {
  const url = "https://relayer.example.test/prefix";
  const client = marketClient({
    url,
    fetch: async (input, init) => {
      const step = steps.shift();
      if (!step) throw new Error("Unexpected request " + input);
      const { method, path, body } = step.request;
      expect(String(input)).toBe(url + path);
      expect(init?.method ?? "GET").toBe(method);
      if (method === "POST") {
        expect(new Headers(init?.headers).get("content-type")).toBe(
          "application/json",
        );
        expect(JSON.parse(String(init?.body))).toStrictEqual(body);
      } else {
        expect(init?.body).toBeUndefined();
      }
      return Response.json(step.body, { status: step.status });
    },
  });
  return { client, done: () => expect(steps).toHaveLength(0) };
}

it("keeps the quoted amounts exact when building an auction", async () => {
  const step = exchange<{
    sellPosition: string;
    buyPosition: string;
    sellShares: string;
  }>("intent-quote");
  const { client, done } = replay(step);
  const { sellPosition, buyPosition, sellShares } = step.request.body;
  const quote = await client.swapQuote({
    sellPosition,
    buyPosition,
    sellShares: BigInt(sellShares),
  });
  expect(quote).toMatchObject({
    buyAmount: 100000000000000000n,
    networkCost: 500000000000000n,
    feeBps: 10,
    block: 21000064,
  });
  expect(swapIntent(quote)).toEqual({
    sellPosition,
    buyPosition,
    sellShares: 250000000n,
    startAmount: 99400599400599400n,
    endAmount: 98901098901098901n,
    auctionStart: 1800000000n,
    auctionEnd: 1800000060n,
    expiresAt: 1800000300n,
  });
  done();
});

it("round-trips the proof, terms and all 124 public values through the order book", async () => {
  const submit = exchange<WireIntent>("intent-submit");
  const book = exchange("intent-book");
  const filled = exchange("intent-status-filled");
  const { client, done } = replay(submit, book, filled);
  const { id } = await client.postIntent(intentFromWire(submit.request.body));
  expect(await client.book("0", 200)).toStrictEqual(book.body);
  filled.request.path = filled.request.path.replace("{id}", id);
  expect(await client.waitForIntent(id)).toStrictEqual(filled.body);
  done();
});

it("returns an open order at the wait limit and asks the hub to refresh by ID only", async () => {
  const open = exchange("intent-status-open");
  const cancel = exchange<{ id: string }>("intent-cancel");
  const { id } = cancel.request.body;
  open.request.path = open.request.path.replace("{id}", id);
  const { client, done } = replay(open, open, open, cancel);
  vi.useFakeTimers();
  try {
    const pending = client.waitForIntent(id, { seconds: 1.5 });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toStrictEqual(open.body);
  } finally {
    vi.useRealTimers();
  }
  expect(await client.refreshIntent(id)).toStrictEqual(cancel.body);
  done();
});

it("pays the maker, receives at the taker's precommitment and preserves the selected notes", async () => {
  const quote = exchange<{
    sellPosition: string;
    buyPosition: string;
    sellShares: string;
    takerPrecommitment: string;
  }>("rfq-quote");
  const accept = exchange<{
    leg: {
      proof: string;
      pv: string[];
      fee: string;
      relayer: string;
      memoHash: string;
      hint: string;
    };
  }>("rfq-accept");
  const settled = exchange("rfq-trade-settled");
  const { client, done } = replay(quote, accept, settled);
  const request = quote.request.body;
  const q = await client.rfqQuote({
    ...request,
    sellShares: BigInt(request.sellShares),
  });
  expect(q).toEqual({
    ...(quote.body as object),
    takerPrecommitment: request.takerPrecommitment,
  });
  const notes = ["first", "second"];
  const terms = {
    role: "taker",
    nonce: q.nonce,
    deadline: 1800000090,
    pay: {
      position: request.sellPosition,
      shares: 10000000n,
      precommitment: q.makerPrecommitment,
    },
    receive: {
      position: request.buyPosition,
      shares: 3120000000000000n,
      precommitment: request.takerPrecommitment,
    },
  };
  expect(rfqTakerLeg(q)).toStrictEqual(terms);
  expect(rfqTakerLeg(q, notes)).toStrictEqual({ ...terms, notes });
  const { leg } = accept.request.body;
  const trade = await client.rfqAccept(q.quoteId, {
    ...leg,
    fee: BigInt(leg.fee),
    pv: leg.pv.map(BigInt),
  });
  expect(trade.state).toBe("proving");
  expect(trade.tradeHash).toBe(q.tradeHash);
  expect(await client.waitForTrade(trade.tradeHash)).toStrictEqual(
    settled.body,
  );
  done();
});

it("keeps polling while an RFQ is proving or settling and stops at confirmation", async () => {
  const settled = exchange("rfq-trade-settled");
  const tradeHash = settled.request.path.split("/").at(-1)!;
  const { client, done } = replay(
    { ...settled, body: { tradeHash, state: "proving" } },
    { ...settled, body: { tradeHash, state: "settling" } },
    settled,
  );
  vi.useFakeTimers();
  try {
    const pending = client.waitForTrade(tradeHash);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toStrictEqual(settled.body);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
  done();
});

it("surfaces the maker's refusal and the HTTP details of an unavailable market", async () => {
  const refused = exchange("rfq-trade-refused");
  const unavailable = exchange("rfq-unavailable");
  const { client, done } = replay(refused, unavailable);
  const hash = refused.request.path.split("/").at(-1)!;
  expect(await client.waitForTrade(hash)).toStrictEqual(refused.body);
  await expect(client.rfqMakers()).rejects.toMatchObject({
    message: "This relayer hosts no RFQ maker.",
    status: 503,
    body: unavailable.body,
  });
  done();
});

it("sends an empty permit for an approved deposit and reads the confirmed receipt", async () => {
  const quote = exchange<{ owner: string; position: string; amount: string }>(
    "deposit-quote",
  );
  const submit = exchange<{ request: DepositRequest; signature: string }>(
    "deposit-submit",
  );
  const status = exchange("deposit-status");
  const { client, done } = replay(quote, submit, status);
  const params = quote.request.body;
  expect(
    await client.depositQuote({ ...params, amount: BigInt(params.amount) }),
  ).toStrictEqual(quote.body);
  const { request, signature } = submit.request.body;
  const result = await client.submitDeposit({ request, signature });
  expect(await client.deposit(result.id)).toStrictEqual(status.body);
  done();
});

it("encodes the deposit address fee cap in token units separately from basis points", async () => {
  const register = exchange<{
    terms: Omit<DepositTerms, "maxFee"> & { maxFee: string };
  }>("deposit-address-register");
  const status = exchange("deposit-address-status");
  const { client, done } = replay(register, status);
  const { terms } = register.request.body;
  const result = await client.registerDepositAddress({
    ...terms,
    maxFee: 3000000n,
  });
  expect(await client.depositAddress(getAddress(result.address))).toStrictEqual(
    status.body,
  );
  done();
});
