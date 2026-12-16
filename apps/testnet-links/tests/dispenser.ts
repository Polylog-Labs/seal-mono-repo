// Run by the Rust browser_round_trip test. A synthetic Sepolia payment and a
// loopback relayer only. Block every external request, including wallet RPCs.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { preview } from "vite";
import config from "../../../config/sepolia/testnet-config.json" with { type: "json" };

const port = Number(process.env.TEST_DISPENSER_PORT);
const code = process.env.TEST_SYNTHETIC_CODE;
assert(port > 0 && port < 65536 && code);
const local = "http://127.0.0.1:" + port;
const server = await preview({
  configFile: false,
  envDir: false,
  root: "apps/web",
  preview: { host: "127.0.0.1", port: 0 },
});
try {
  const origin = server.resolvedUrls!.local[0];
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
    });
    let donations = 0;
    let proofs = 0;
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(origin).origin) return route.continue();
      if (
        url.origin !== config.relayerUrl ||
        !url.pathname.startsWith("/relay/testnet/")
      )
        return route.abort();
      assert.equal(url.search, "");
      if (url.pathname.endsWith("/donate")) donations++;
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
    await page.goto(new URL("/testnet", origin).href);
    await page.getByText("No payments available").waitFor();
    await click("Donate");
    const field = page.getByLabel("Payment link", { exact: true });
    await field.fill("not a payment");
    await page.getByRole("alert").waitFor();
    const link = "https://app.sealpool.app/#claim=" + code;
    await field.fill(link);
    await page.getByText("10 test USDC").waitFor();
    const consent = page.getByRole("checkbox");
    await consent.check();
    await field.fill("invalid");
    await field.fill(link);
    assert(!(await consent.isChecked()));
    assert.equal(donations, 0);
    await consent.check();
    await click("Donate link");
    await page.getByText("Payment donated", { exact: true }).waitFor();
    assert.equal(donations, 1);
    await click("Receive");
    await click("Get a payment link");
    await click("Stop");
    await click("Get a payment link");
    await page
      .getByText("Couldn’t get your link")
      .waitFor({ timeout: 120_000 });
    await page.reload();
    const claim = page.getByRole("link", { name: "Open in SEAL" });
    assert.equal(await claim.getAttribute("href"), "/#claim=" + code);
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
} finally {
  await server.close();
}
