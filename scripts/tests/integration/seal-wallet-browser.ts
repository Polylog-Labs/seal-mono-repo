/** Optional Chromium exercise for the CLI on the local payments fork. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium } from "playwright";
import { repositoryRoot } from "../../lib/intent-service-binary.ts";
import { sealCli, type sealAccount } from "../../lib/position-fork.ts";

export async function watchWallet(
  account: Awaited<ReturnType<typeof sealAccount>>,
  rpc: string,
  usdc: string,
  privateTrade = false,
) {
  assert.equal(new URL(rpc).hostname, "127.0.0.1");
  const cli = (...args: string[]) =>
    sealCli(account, ["--rpc-url", rpc, ...args]);
  const browser = await chromium.launch();
  const local = spawn(
    join(repositoryRoot, "seal-cli/target/release/seal"),
    [
      "--json",
      "--config",
      account.deployment,
      "--rpc-url",
      rpc,
      "--key-file",
      account.key,
      "--db",
      account.db,
      "wallet",
      "open",
      "--no-open",
      "--timeout",
      "4m",
    ],
    { env: {}, stdio: ["ignore", "pipe", "inherit"] },
  );
  const closed = once(local, "exit");
  try {
    const lines = createInterface({ input: local.stdout });
    const line = await lines[Symbol.asyncIterator]().next();
    assert.ok(!line.done, "Wallet did not start");
    const { data } = JSON.parse(line.value);
    assert.equal(data.readOnly, true);
    assert.match(data.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const link = await readFile(data.urlFile, "utf8");
    assert.ok(link.startsWith(data.origin + "/open/"));
    const page = await browser.newPage({
      javaScriptEnabled: false,
      viewport: { width: 1280, height: 880 },
    });
    page.setDefaultTimeout(20_000);
    let unexpected = false;
    page.on("pageerror", () => {
      unexpected = true;
    });
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin !== data.origin || url.hash || url.search)
        unexpected = true;
    });
    // Do not include the viewing link in test reports.
    await page.goto(link).catch(() => {
      throw new Error("Wallet page did not open");
    });
    await page.locator("#wallet").waitFor();
    assert.ok(page.url().startsWith(data.origin + "/view/"));
    assert.equal(await page.locator("script").count(), 0);
    await page
      .locator("#positions")
      .getByText("Aave", { exact: true })
      .first()
      .waitFor();
    await page.getByText("No open orders").waitFor();
    const create = [
      "intent",
      "create",
      usdc,
      "eth",
      "10000000",
      "--start-amount",
      "5000000000000000",
      "--delay",
      "0",
      "--duration",
      "3600",
      "--hold",
      "3600",
    ];
    assert.equal((await cli(...create)).execute, false);
    const order = await cli(...create, "--execute");
    const orders = page.locator("#orders");
    await orders.getByText("USDC → ETH", { exact: true }).waitFor();
    await page
      .locator("#positions")
      .getByText(/shares held/)
      .first()
      .waitFor();
    await orders.locator(".summary").first().click();
    await orders.getByText(order.id, { exact: true }).waitFor();
    await page.locator("#resume").click();
    await page.locator("#privacy").click();
    assert.ok((await page.locator("#total").innerText()).includes("••"));
    await page.locator("#privacy").click();
    await page.setViewportSize({ width: 360, height: 780 });
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.reload();
    await orders.getByText("USDC → ETH", { exact: true }).waitFor();
    await cli("intent", "cancel", order.id, "--execute");
    await page.getByText("No open orders").waitFor();
    await page.locator("#history").click();
    await orders.getByText("Cancelled", { exact: true }).waitFor();
    if (privateTrade) {
      await orders.getByText("USDC → WETH", { exact: true }).click();
      await orders.getByText("Expected", { exact: true }).waitFor();
      await orders.getByText("Trade hash", { exact: true }).waitFor();
    }
    await page.locator("#close").click();
    await page.getByText("Wallet view closed").waitFor();
    assert.equal(await orders.locator(".details").count(), 0);
    assert.equal(unexpected, false);
    local.kill("SIGINT");
    await closed;
    assert.equal(existsSync(data.urlFile), false);
    console.log(
      "PASS: browser observed another CLI creating and cancelling an order",
    );
  } finally {
    if (local.exitCode === null && local.signalCode === null)
      local.kill("SIGTERM");
    await Promise.all([browser.close(), closed]);
  }
}
