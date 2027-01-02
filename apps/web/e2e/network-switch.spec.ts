import { readFileSync } from "node:fs";
import { walletCatalog } from "../../../scripts/lib/wallet-inputs";
import { mockAppleBridge } from "./fixtures/apple-bridge";
import {
  accountSignup,
  createAccount,
  openPage,
} from "./fixtures/account-setup";
import { accountCatalog } from "./fixtures/seal-pool";
import { expect, test, type Page } from "./fixtures/test";

// The account test downloads a recovery sheet. Keep it out of test artifacts.
test.use({ trace: "off", screenshot: "off", video: "off" });

const catalog = walletCatalog((file) =>
  readFileSync(new URL("../../../" + file, import.meta.url)),
);
const trigger = (page: Page, name: string) =>
  page.getByRole("button", { name: "Network: " + name, exact: true });
const option = (page: Page, name: string) =>
  page.getByRole("menuitemradio", { name: new RegExp("^" + name) });

test.beforeEach(async ({ page, context }, info) => {
  if (["macOS", "iPhone"].includes(info.project.name))
    await mockAppleBridge(page);
  // The dev servers use a single-network fixture. A prebuilt networks wallet
  // loads its own networks-config.json, which this route does not match.
  await page.route(accountCatalog, (route) =>
    route.fulfill({ contentType: "application/json", body: catalog }),
  );
  await context.route(
    (url) => url.protocol === "https:",
    (route) =>
      route.fulfill({
        status: 503,
        headers: { "access-control-allow-origin": "*" },
        json: { error: "offline" },
      }),
  );
  await page.addInitScript(() => {
    const calls: string[] = [];
    Object.assign(window, {
      walletCalls: calls,
      documentId: crypto.randomUUID(),
      ethereum: {
        request: ({ method }: { method: string }) => {
          calls.push(method);
          throw new Error("Network selection cannot authorize a wallet");
        },
      },
    });
  });
});

async function choose(page: Page, from: string, to: string) {
  await trigger(page, from).click();
  await expect(option(page, from)).toHaveAttribute("aria-checked", "true");
  for (const name of ["Ethereum", "Base", "Sepolia", "Sandbox"])
    await expect(option(page, name)).toBeEnabled();
  await expect(option(page, "Sepolia")).toContainText("Test funds");
  await option(page, to).click();
  await expect(trigger(page, to)).toBeVisible();
}

test("one PDF check covers Ethereum, Base and Sepolia", async ({
  page,
}, info) => {
  test.skip(
    ["macOS", "iPhone"].includes(info.project.name),
    "The native app has a different backup flow.",
  );
  await page.goto("/?network=ethereum");
  await accountSignup(page).click();
  await page
    .getByRole("dialog", { name: "SEAL is in beta" })
    .getByRole("button", { name: "I understand" })
    .click();
  await createAccount(page, { opened: true });
  for (const [from, to] of [
    ["Ethereum", "Base"],
    ["Base", "Sepolia"],
    ["Sepolia", "Ethereum"],
  ]) {
    await choose(page, from, to);
    await expect(page.getByTestId("private-balance")).toBeVisible();
    await expect(page.locator(".recovery-notice")).toHaveCount(0);
    await openPage(page, "Settings");
    await expect(
      page.getByRole("region", { name: "Account and backup" }),
    ).toContainText(/Checked .*Your 24 words restore this account anywhere/);
    await openPage(page, "Overview");
  }
});

test("signup opens public pool activity on the current or another network without a wallet", async ({
  page,
}) => {
  await page.goto("/?network=ethereum");
  const signup = page.locator(".account-signup");
  const activity = page.getByRole("button", {
    name: "Pool activity",
    exact: true,
  });
  const visit = (network: string) =>
    signup.getByRole("button", { name: "View pool activity on " + network });
  await expect(
    signup.getByRole("button", { name: "Try sandbox mode" }),
  ).toBeVisible();
  const documentId = await page.evaluate(() =>
    Reflect.get(window, "documentId"),
  );
  for (const network of ["Ethereum", "Base"]) {
    await visit(network).click();
    await expect(trigger(page, network)).toBeVisible();
    await expect(activity).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByRole("group", { name: "Pool activity filter" }),
    ).toBeVisible();
    await expect(signup).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await openPage(page, "Overview");
    await expect(signup).toBeVisible();
  }
  await page.goBack();
  await expect(trigger(page, "Ethereum")).toBeVisible();
  await expect(signup).toBeVisible();
  await page.goForward();
  await expect(trigger(page, "Base")).toBeVisible();
  await expect(activity).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => Reflect.get(window, "documentId"))).toBe(
    documentId,
  );
  expect(await page.evaluate(() => Reflect.get(window, "walletCalls"))).toEqual(
    [],
  );
});

test("iPhone Margin is opt-in and separates sandbox and live settings @ios", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "iPhone", "Uses the native iPhone menu.");
  const margin = page.getByRole("switch", { name: "Margin", exact: true });
  const liveSettings = async (network: string) => {
    await page
      .getByRole("button", { name: "View pool activity on " + network })
      .click();
    await openPage(page, "Settings");
  };
  await page.route("**/src/preview/use-trading-market.ts", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
        import { testMarket } from "/e2e/fixtures/margin-market.ts";
        const market = testMarket(1);
        export const useTradingMarket = () => ({ market, refresh() {} });
      `,
    }),
  );
  await page.goto("/sandbox?network=ethereum#settings");
  await expect(margin).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("switch", { name: "Looped yield" })).toHaveCount(
    0,
  );
  await margin.click();
  await openPage(page, "Margin");
  await expect(page.locator("#margin-multiplier")).toBeVisible();
  await page.getByRole("button", { name: "SEAL balance" }).click();
  await page.getByRole("button", { name: "SEAL position" }).click();
  await page.getByRole("option", { name: /^ETH .*on Aave/ }).click();
  await expect(page.locator("#margin-collateral-hint")).toContainText(
    "Overview → ETH → Stop earning",
  );
  await choose(page, "Sandbox", "Ethereum");
  await liveSettings("Ethereum");
  await expect(margin).toHaveAttribute("aria-checked", "false");
  await margin.click();
  await choose(page, "Ethereum", "Base");
  await liveSettings("Base");
  await expect(margin).toHaveAttribute("aria-checked", "true");
  await openPage(page, "Margin");
  // The offline fixture has no RPC. The desk should offer retry without
  // connecting a wallet or substituting sandbox balances.
  await expect(page.getByText("Could not load Aave markets.")).toBeVisible();
  await page.goto("/?network=sepolia&page=settings");
  await expect(trigger(page, "Sepolia")).toBeVisible();
  await expect(page.locator(".settings-page")).toBeVisible();
  await expect(margin).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, "walletCalls"))).toEqual(
    [],
  );
});

test("the three wallet networks switch offline before signup and restore the right history entry", async ({
  page,
}) => {
  const relayers = new Set<string>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/relay/info") relayers.add(url.hostname);
  });
  await page.goto("/");
  await expect(trigger(page, "Sepolia")).toBeVisible();
  await expect.poll(() => [...relayers]).toEqual(["intent.sealpool.app"]);
  const documentId = () =>
    page.evaluate(() => Reflect.get(window, "documentId"));
  const first = await documentId();
  await choose(page, "Sepolia", "Ethereum");
  await expect
    .poll(() => relayers.has("intent-ethereum.sealpool.app"))
    .toBe(true);
  await expect(page).toHaveURL(/\?deployment=ethereum-0x/);
  await choose(page, "Ethereum", "Base");
  await expect.poll(() => relayers.has("intent-base.sealpool.app")).toBe(true);
  await expect(page).toHaveURL(/\?deployment=base-0x/);
  await page.goBack();
  await expect(trigger(page, "Ethereum")).toBeVisible();
  await page.goBack();
  await expect(trigger(page, "Sepolia")).toBeVisible();
  await page.goForward();
  await expect(trigger(page, "Ethereum")).toBeVisible();
  await page.goForward();
  await expect(trigger(page, "Base")).toBeVisible();
  expect(await documentId()).toBe(first);
  expect(await page.evaluate(() => Reflect.get(window, "walletCalls"))).toEqual(
    [],
  );
  await page.goto("/");
  await expect(trigger(page, "Base")).toBeVisible();
  await page.goto("/?network=ethereum");
  await choose(page, "Ethereum", "Sepolia");
  await page.reload();
  await expect(trigger(page, "Sepolia")).toBeVisible();
});

test("a slow Ethereum relay cannot delay the picker or replace a later Base choice", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const request = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== "https://intent-ethereum.sealpool.app/relay/info")
        return request(input, init);
      document.documentElement.dataset.discovery = "waiting";
      await new Promise<void>((resolve) =>
        window.addEventListener("finish-discovery", () => resolve(), {
          once: true,
        }),
      );
      document.documentElement.dataset.discovery = "done";
      return new Response("Unavailable", { status: 503 });
    };
  });
  await page.goto("/?network=ethereum#activity");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-discovery", "waiting");
  await choose(page, "Ethereum", "Base");
  expect(new URL(page.url()).hash).toBe("");
  await page.evaluate(() =>
    window.dispatchEvent(new Event("finish-discovery")),
  );
  await expect(html).toHaveAttribute("data-discovery", "done");
  await expect(trigger(page, "Base")).toBeVisible();
  await page.reload();
  await expect(trigger(page, "Base")).toBeVisible();
});

test("a sandbox visit keeps the chosen wallet and its demo balance separate", async ({
  page,
}) => {
  await page.goto("/?network=base");
  await choose(page, "Base", "Sandbox");
  await expect(page.getByTestId("private-balance")).toContainText("$31,415.92");
  await choose(page, "Sandbox", "Ethereum");
  await expect(page.locator(".account-signup")).toBeVisible();
  await expect(page.getByTestId("private-balance")).toHaveCount(0);
  await expect(page.locator(".network-menu")).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, "walletCalls"))).toEqual(
    [],
  );
});
