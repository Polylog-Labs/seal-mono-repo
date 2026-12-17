import { serveOfflineRelayer } from "./fixtures/sepolia-network";
import { saveLockedAccount } from "./fixtures/account-setup";
import { expect, test } from "./fixtures/test";
import { navigateMobile } from "./mobile-navigation";
import deployed from "../test-support/fork-deployment.ts";
import { accountCatalog } from "./fixtures/seal-pool";

const custom = "https://custom-rpc.example/rpc?key=browser-test";
for (const width of [1440, 390]) {
  test(`custom RPC tests, persists, fails closed, and resets at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    // The synthetic Sepolia catalog, whichever file this server serves it from.
    await page.route(accountCatalog, (route) =>
      route.fulfill({ json: deployed }),
    );
    // Only the RPC state is under test. Both reloads discover the same offline relayer.
    await serveOfflineRelayer(page);
    let wrongChain = true,
      offline = false;
    const defaults: string[] = [],
      calls: string[] = [];
    await page.route(
      (url) =>
        [deployed.rpcUrl, ...deployed.rpcFallbacks].some(
          (rpc) => new URL(rpc).href === url.href,
        ),
      async (route) => {
        defaults.push(route.request().url());
        await route.abort();
      },
    );
    await page.route("https://custom-rpc.example/**", async (route) => {
      if (offline) return route.abort();
      const body = route.request().postDataJSON();
      const reply = (q: any) => {
        calls.push(q.method);
        let result: unknown = "0x";
        if (q.method === "eth_chainId")
          result = wrongChain ? "0x1" : "0xaa36a7";
        if (q.method === "eth_getCode") result = "0x6000";
        if (q.method === "eth_getLogs") result = [];
        if (q.method === "eth_blockNumber")
          result = `0x${(deployed.rpcPolicy.checkpoint.number + 10).toString(16)}`;
        if (q.method === "eth_getBlockByNumber")
          result = {
            number: `0x${(q.params[0] === "latest" ? deployed.rpcPolicy.checkpoint.number + 10 : deployed.rpcPolicy.checkpoint.number).toString(16)}`,
            hash: deployed.rpcPolicy.checkpoint.hash,
            timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
            parentHash: deployed.rpcPolicy.checkpoint.hash,
            nonce: "0x0000000000000000",
            difficulty: "0x0",
            gasLimit: "0x100000",
            gasUsed: "0x0",
            miner: deployed.pool,
            extraData: "0x",
            transactions: [],
          };
        return { jsonrpc: "2.0", id: q.id, result };
      };
      await route.fulfill({
        json: Array.isArray(body) ? body.map(reply) : reply(body),
      });
    });
    await saveLockedAccount(page, deployed);
    await page.goto("/");
    if (width < 760) await navigateMobile(page, "Settings");
    else
      await page.getByRole("button", { name: "Settings", exact: true }).click();
    const panel = page.getByRole("region", {
      name: "RPC connection",
      exact: true,
    });
    const input = panel.getByLabel("Custom RPC URL");
    await input.fill(custom);
    await expect(input).toHaveAttribute("type", "password");
    await panel
      .getByRole("button", { name: "Test connection", exact: true })
      .click();
    await expect(panel.getByRole("alert")).toContainText("Wrong network");
    expect(calls).toEqual(["eth_chainId"]);
    await expect(
      panel.getByRole("button", { name: "Save and reload" }),
    ).toBeDisabled();
    wrongChain = false;
    await panel
      .getByRole("button", { name: "Test connection", exact: true })
      .click();
    await expect(panel.getByRole("status")).toContainText("Connected · Block");
    // A passed test reads as a success: green, not the fine print's grey.
    const [red, green, blue] = (
      await panel
        .getByRole("status")
        .evaluate((element) => getComputedStyle(element).color)
    )
      .match(/\d+/g)!
      .map(Number);
    expect(green).toBeGreaterThan(red + 40);
    expect(green).toBeGreaterThan(blue);
    await panel.screenshot({
      path: info.outputPath(`rpc-settings-connected-${width}.png`),
    });
    await panel.getByRole("button", { name: "Save and reload" }).click();
    await expect(panel).toContainText("Custom RPC active · No public fallback");
    await expect(input).toHaveValue(custom);
    defaults.length = 0;
    offline = true;
    await page.reload();
    if (width < 760) await navigateMobile(page, "Settings");
    else
      await page.getByRole("button", { name: "Settings", exact: true }).click();
    await panel
      .getByRole("button", { name: "Test connection", exact: true })
      .click();
    await expect(panel.getByRole("alert")).toContainText(
      "Could not reach this RPC",
    );
    expect(defaults).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await panel.screenshot({
      path: info.outputPath(`rpc-settings-${width}.png`),
    });
    await panel.getByRole("button", { name: "Use default RPCs" }).click();
    await expect(panel).toContainText("Default RPCs");
    await expect(input).toHaveValue("");
    expect(
      await page.evaluate(
        (key) => localStorage.getItem(key),
        `seal:rpc:v1:${deployed.chainId}:network`,
      ),
    ).toBeNull();
  });
}
