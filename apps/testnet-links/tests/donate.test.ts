import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codes, donateAll } from "../server/donate.ts";
import { Inventory, publish } from "../server/inventory.ts";

test("reads links from a text file or a campaign, once each", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "seal-donate-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const text = join(dir, "links.txt");
  writeFileSync(
    text,
    "https://app.sealpool.app/#claim=one\n\nhttps://app.sealpool.app/#claim=two-_\r\nhttps://app.sealpool.app/#claim=one\n",
  );
  assert.deepEqual(codes(text), ["one", "two-_"]);
  writeFileSync(text, "https://app.sealpool.app/#payment=secret\n");
  assert.throws(
    () => codes(text),
    (error: Error) =>
      /Entry 1/.test(error.message) && !error.message.includes("secret"),
  );
  const inventory = join(dir, "inventory.sqlite");
  publish(
    inventory,
    { id: "a", asset: "USDC", count: 1, amount: "10", expires: Date.now() },
    [{ commitment: "c", code: "three" }],
  );
  new Inventory(inventory, 12).close();
  assert.deepEqual(codes(inventory), ["three"]);
});

test("waits for the transfer, marks app links and never repeats an unclear answer", async (t) => {
  const replies = [425, 200, 409, 503];
  const bodies: unknown[] = [];
  const server = createServer(async (request, response) => {
    let data = "";
    for await (const chunk of request) data += chunk;
    bodies.push(JSON.parse(data));
    response.writeHead(replies.shift() ?? 404).end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const relayer = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  let waits = 0;
  const wait = async (ms: number) => {
    assert.equal(ms, 12_000);
    waits++;
  };
  assert.deepEqual(await donateAll(["a", "b", "c"], true, relayer, wait), {
    added: 1,
    already: 1,
    failed: 1,
  });
  assert.equal(waits, 1);
  assert.deepEqual(
    bodies,
    ["a", "a", "b", "c"].map((code) => ({ code, app: true })),
  );
  await assert.rejects(donateAll(["d"], false, relayer, wait), /dispenser/);
  assert.deepEqual(bodies.at(-1), { code: "d" });
});
