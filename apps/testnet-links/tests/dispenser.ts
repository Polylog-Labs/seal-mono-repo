// Run by the Rust browser_round_trip test. A synthetic Sepolia payment and a
// loopback relayer only. Block every external request, including wallet RPCs.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { preview } from "vite";
import config from "../../../config/sepolia/testnet-config.json" with { type: "json" };

const port = Number(process.env.TEST_DISPENSER_PORT);
const code = process.env.TEST_SYNTHETIC_CODE;
assert(port > 0 && port < 65536 && code);
const forApp = process.env.TEST_PAYMENT_MODE === "aave";
const local = "http://127.0.0.1:" + port;
const server = await preview({
  configFile: false,
  envDir: false,
  root: "apps/web",
  preview: { host: "127.0.0.1", port: 0 },
});
try {
  await run();
} finally {
  await server.close();
}

async function run() {
  const origin = server.resolvedUrls!.local[0];
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
    });
    let donations = 0;
    let status: "ok" | "missing" | "wrong-pool" = "ok";
    let donationStatus = 425;
    let proofs = 0;
    let hideInventory = false;
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(origin).origin) return route.continue();
      if (
        url.origin !== config.relayerUrl ||
        !url.pathname.startsWith("/relay/testnet/")
      )
        return route.abort();
      assert.equal(url.search, "");
      if (url.pathname.endsWith("/status")) {
        assert.equal(route.request().method(), "GET");
        if (hideInventory)
          return route.fulfill({
            json: { chainId: config.chainId, pool: config.pool, remaining: 0 },
          });
        if (status === "missing") return route.fulfill({ status: 404 });
        if (status === "wrong-pool")
          return route.fulfill({
            json: {
              chainId: config.chainId,
              pool: "0x" + "ab".repeat(20),
              remaining: 10,
            },
          });
      }
      if (url.pathname.endsWith("/donate")) {
        donations++;
        assert(route.request().postDataJSON().code === code);
        if (donationStatus)
          return route.fulfill({ status: donationStatus, json: {} });
      }
      const response = await route.fetch({
        url: local + url.pathname,
        maxRedirects: 0,
      });
      // Lose exactly the first successful response, after assignment.
      if (url.pathname.endsWith("/redeem") && response.ok() && ++proofs === 1)
        return route.abort();
      return route.fulfill({ response });
    });
    const click = (name: string) =>
      page.getByRole("button", { name, exact: true }).click();
    await page.clock.install();
    await page.goto(new URL("/testnet", origin).href);
    await page.getByText("No payments available").waitFor();
    await click("Donate");
    const field = page.getByLabel("Payment link", { exact: true });
    await field.fill("not a payment");
    await page.getByRole("alert").waitFor();
    const link = "https://app.sealpool.app/#claim=" + code;
    await field.fill(link);
    await page
      .getByText(forApp ? "123.456789012345 USDC Aave shares" : "10 test USDC")
      .waitFor();
    const consent = page.getByRole("checkbox", { name: /^I agree/ });
    await consent.check();
    await field.fill("invalid");
    await field.fill(link);
    assert(!(await consent.isChecked()));
    assert.equal(donations, 0);

    const keep = page.getByRole("checkbox", { name: /Keep this link/ });
    if (forApp) await keep.check();

    // No link leaves the tab while the dispenser is disabled or serves a different pool.
    // After recovery, retry the same text and consent without creating another payment.
    for (const problem of ["missing", "wrong-pool"] as const) {
      status = problem;
      await consent.check();
      await click("Donate link");
      await page
        .getByRole("alert")
        .filter({ hasText: /Test payments are offline/ })
        .waitFor();
      assert.equal(await field.inputValue(), link);
      assert.equal(await keep.isChecked(), forApp);
      await page.clock.fastForward(61_000);
      assert.equal(donations, 0);
    }
    status = "ok";

    if (forApp) {
      donationStatus = 0;
      await click("Donate link");
      await page.getByText("Payment donated", { exact: true }).waitFor();
      await page.getByText(/Reserved for iPhone.*Settings/).waitFor();
      await click("Receive");
      await page.getByText("No payments available").waitFor();
      await page.getByText(/Links kept for iPhone/).waitFor();
      assert.equal(donations, 1);
      const statusUrl = local + "/relay/testnet/status";
      const remaining = async (query: string) => {
        const reply = await fetch(statusUrl + query, {
          headers: { "X-Real-IP": "127.0.0.1" },
        });
        assert.equal(reply.status, 200);
        return (await reply.json()).remaining;
      };
      assert.equal(await remaining(""), 0);
      assert.equal(await remaining("?app=true"), 1);
      return;
    }

    // A wallet confirmation may precede the transfer reaching the RPC.
    // Only retry the approved link, while the donor is still waiting.
    const waitForHistory = async () => {
      await consent.check();
      await click("Donate link");
      await page
        .getByRole("status")
        .filter({ hasText: /Waiting for the relayer/ })
        .waitFor();
    };
    await waitForHistory();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      390,
    );
    await click("Stop");
    assert(!(await consent.isChecked()));
    await page.clock.fastForward(61_000);
    assert.equal(donations, 1);
    await waitForHistory();
    await consent.uncheck();
    await page.clock.fastForward(61_000);
    assert.equal(donations, 2);
    await waitForHistory();
    await field.fill("invalid");
    await field.fill(link);
    await page.clock.fastForward(61_000);
    assert.equal(donations, 3);
    await waitForHistory();
    await click("Receive");
    await page.clock.fastForward(61_000);
    assert.equal(donations, 4);
    await click("Donate");
    await field.fill(link);

    // A suspended tab must not donate after the retry window. An ambiguous
    // server error must never resubmit the link automatically.
    await waitForHistory();
    await page.clock.fastForward(31 * 60_000);
    await page
      .getByRole("alert")
      .filter({ hasText: /Check the link/ })
      .waitFor();
    assert.equal(donations, 5);
    donationStatus = 503;
    await consent.check();
    await click("Donate link");
    await page
      .getByRole("alert")
      .filter({ hasText: /Couldn’t confirm/ })
      .waitFor();
    await page.clock.fastForward(61_000);
    assert.equal(donations, 6);

    donationStatus = 425;
    await waitForHistory();
    donationStatus = 0;
    await page.clock.fastForward(11_000);
    assert.equal(donations, 7);
    await page.clock.fastForward(1_100);
    await page.getByText("Payment donated", { exact: true }).waitFor();
    await page.clock.fastForward(61_000);
    assert.equal(donations, 8);
    // The loopback relayer issues real-time puzzle deadlines.
    await page.clock.setSystemTime(new Date());
    hideInventory = true;
    await click("Receive");
    await page.getByText("No payments available").waitFor();
    hideInventory = false;
    await page.clock.fastForward(15_100);
    await page.getByText("1 payment available", { exact: true }).waitFor();
    await page.clock.setSystemTime(new Date());
    await click("Get a payment link");
    await click("Stop");
    await click("Get a payment link");
    await page
      .getByText("Couldn’t get your link")
      .waitFor({ timeout: 120_000 });
    await page.reload();
    const claim = page.getByRole("link", { name: "Open in SEAL" });
    assert.equal(
      await claim.getAttribute("href"),
      "/?network=sepolia#claim=" + code,
    );
    assert.equal(proofs, 1);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      390,
    );
    assert(
      !(
        await page.evaluate(() =>
          JSON.stringify([localStorage, sessionStorage]),
        )
      ).includes(code),
    );
    await click("Forget link");
    await click("Forget link");
    await page.getByText("No payments available").waitFor();
    assert.equal(await claim.count(), 0);
  } finally {
    await browser.close();
  }
}
