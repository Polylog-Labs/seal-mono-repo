import { createServer, type Server } from "node:http";
import { expect, test } from "./fixtures/test";
import { starkProverVersion } from "../../../scripts/build/stark-prover-version.ts";

let attacker: Server;
let attackerOrigin: string;

test.beforeAll(async () => {
  attacker = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(
      "<!doctype html><title>Foreign origin</title><body>Attacker</body>",
    );
  });
  await new Promise<void>((resolve) =>
    attacker.listen(0, "127.0.0.1", resolve),
  );
  const address = attacker.address();
  if (!address || typeof address === "string")
    throw new Error("Missing test port");
  attackerOrigin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    attacker.close((error) => (error ? reject(error) : resolve())),
  );
});

test("a sibling origin loses its opener reference to the account app", async ({
  page,
  context,
  baseURL,
}) => {
  // A different port is a different origin but the same site: this also checks
  // the boundary that SameSite cookies alone cannot enforce.
  await page.goto(attackerOrigin);
  const opened = context.waitForEvent("page");
  await page.evaluate((url) => {
    (window as unknown as { victim: Window | null }).victim = window.open(url);
  }, `${baseURL}/sandbox`);
  const app = await opened;
  await app.waitForLoadState("domcontentloaded");
  expect(await app.evaluate(() => window.opener === null)).toBe(true);
  expect(
    await page.evaluate(
      () => (window as unknown as { victim: Window }).victim.closed,
    ),
  ).toBe(true);
  await app.close();
});

test("foreign sites cannot frame or embed app resources", async ({
  page,
  baseURL,
}) => {
  const messages: string[] = [];
  page.on("console", (message) => messages.push(message.text()));
  await page.goto(attackerOrigin);
  await page.evaluate((url) => {
    const frame = document.createElement("iframe");
    frame.src = url;
    document.body.append(frame);
  }, `${baseURL}/sandbox`);
  await expect
    .poll(() => messages.join("\n"))
    .toMatch(/frame-ancestors|X-Frame-Options/);
  await expect
    .poll(() =>
      page.evaluate(() => document.querySelector("iframe")!.contentDocument),
    )
    .toBeNull();
  const readable = await page.evaluate(async (url) => {
    try {
      await fetch(url, { mode: "no-cors" });
      return true;
    } catch {
      return false;
    }
  }, `${baseURL}/preview-config.json`);
  expect(readable).toBe(false);
});

test("security headers cover documents, workers and API responses", async ({
  request,
}) => {
  for (const path of [
    "/sandbox",
    `/prover/${starkProverVersion()}/stark-prover.js`,
    "/api/sepolia-rpc",
  ]) {
    const response = await request.get(path);
    expect(response.headers()["cross-origin-opener-policy"]).toBe(
      "same-origin",
    );
    expect(response.headers()["cross-origin-embedder-policy"]).toBe(
      "require-corp",
    );
    expect(response.headers()["cross-origin-resource-policy"]).toBe(
      "same-origin",
    );
    expect(response.headers()["referrer-policy"]).toBe("no-referrer");
    expect(response.headers()["x-frame-options"]).toBe("DENY");
    expect(response.headers()["x-content-type-options"]).toBe("nosniff");
  }
});
