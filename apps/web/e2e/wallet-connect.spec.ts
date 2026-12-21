import { expect, test, type Page } from "./fixtures/test";
import mock from "../test-support/fork-deployment.ts";
import { SEAL_POOL } from "@seal-pool/sdk/stark";
import { servePool } from "./fixtures/seal-pool";

const ADDRESS = "0x04e700000000000000000000000000000000c8c6";

/**
 * Browser wallets as extensions inject them: each announces itself over EIP-6963, and
 * window.ethereum is a wrapper, never the announced object itself (MetaMask's proxy; Brave). The
 * approval prompt takes `delay` ms.
 */
async function wallets(page: Page, names: [string, string][], delay = 600) {
  await page.addInitScript(
    ({ names, delay, address }) => {
      const provider = (name: string) => ({
        isMetaMask: true,
        ...(name === "Brave Wallet" ? { isBraveWallet: true } : {}),
        on() {},
        removeListener() {},
        async request({
          method,
          params,
        }: {
          method: string;
          params?: unknown[];
        }) {
          const granted = (window as any).__granted ?? {};
          if (method === "eth_accounts") return granted[name] ? [address] : [];
          if (method === "eth_requestAccounts") {
            await new Promise((resolve) => setTimeout(resolve, delay));
            (window as any).__granted = { ...granted, [name]: true };
            (window as any).__connected = name;
            return [address];
          }
          if (method === "eth_chainId") return "0xaa36a7";
          if (method === "net_version") return "11155111";
          if ((window as any).claimRpc)
            return (window as any).claimRpc(method, params);
          throw new Error(`Unsupported ${method}`);
        },
      });
      const announced = names.map(([name, rdns]) => ({
        info: { uuid: rdns, name, icon: "", rdns },
        provider: provider(name),
      }));
      (window as any).ethereum = { ...announced.at(-1)!.provider };
      window.addEventListener("eip6963:requestProvider", () => {
        for (const detail of announced)
          window.dispatchEvent(
            new CustomEvent("eip6963:announceProvider", {
              detail: Object.freeze(detail),
            }),
          );
      });
      // Anything that opens over the page while connecting, and any reload.
      (window as any).__opened = [];
      new MutationObserver(() => {
        for (const dialog of document.querySelectorAll(
          '[role="dialog"], .dock-panel:not([hidden]) .modal',
        ))
          (window as any).__opened.push(
            dialog.getAttribute("aria-label") ??
              dialog.querySelector("h2")?.textContent ??
              "dialog",
          );
      }).observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
      });
      sessionStorage.setItem(
        "loads",
        String(Number(sessionStorage.getItem("loads") ?? 0) + 1),
      );
    },
    { names, delay, address: ADDRESS },
  );
}

test("a connected wallet can request its deferred ETH and retry after declining", async ({
  page,
}) => {
  const pool = mock.sealPool.pool.toLowerCase();
  const pending = SEAL_POOL.encodeFunctionData("pending", [ADDRESS]);
  const sent: { from: string; to: string; data: string }[] = [];
  await page.exposeFunction(
    "claimRpc",
    (
      method: string,
      [call]: { from: string; to: string; data: string }[] = [],
    ) => {
      if (
        method === "eth_call" &&
        call.to?.toLowerCase() === pool &&
        call.data === pending
      )
        return SEAL_POOL.encodeFunctionResult("pending", [
          125_000_000_000_000_000n,
        ]);
      if (method === "eth_blockNumber") return "0x1";
      if (method === "eth_estimateGas") return "0x10000";
      if (method === "eth_sendTransaction") {
        sent.push(call);
        throw new Error("User rejected the request");
      }
      throw new Error(`Unexpected wallet call ${method}`);
    },
  );
  await wallets(page, [["MetaMask", "io.metamask"]], 0);
  await servePool(page, mock);
  await page.goto("/?page=notes");
  const notice = page.getByRole("status", { name: "ETH to claim" });
  await expect(notice).toHaveCount(0);
  await page
    .getByRole("banner")
    .getByRole("button", { name: "Connect wallet" })
    .click();
  await expect(notice).toContainText("0.125 ETH");
  const claim = notice.getByRole("button", { name: "Claim ETH" });
  await claim.click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({
    from: ADDRESS,
    to: pool,
    data: SEAL_POOL.encodeFunctionData("claim"),
  });
  await expect(claim).toBeEnabled();
});

test("several browser wallets (Brave): Connect asks which one, then connects it", async ({
  page,
}) => {
  await wallets(page, [
    ["Brave Wallet", "com.brave.wallet"],
    ["MetaMask", "io.metamask"],
  ]);
  await servePool(page, mock);
  await page.goto("/?page=notes");
  const header = page.getByRole("banner");
  await header.getByRole("button", { name: "Connect wallet" }).click();
  const menu = page.getByRole("menu", { name: "Choose a wallet" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Brave Wallet",
    "MetaMask",
  ]);
  await menu.getByRole("menuitem", { name: "Brave Wallet" }).click();
  await expect(menu).toHaveCount(0);
  await expect(
    header.getByRole("button", { name: /^Brave Wallet · 0x04e7…/i }),
  ).toBeVisible();
  expect(await page.evaluate(() => (window as any).__connected)).toBe(
    "Brave Wallet",
  );
  expect(await page.evaluate(() => (window as any).__opened)).toEqual([]);
  expect(await page.evaluate(() => sessionStorage.getItem("loads"))).toBe("1");
});

test("connecting a wallet keeps the page in place: the pill says Connecting…, no panel opens", async ({
  page,
}) => {
  await wallets(page, [["MetaMask", "io.metamask"]], 1500);
  await servePool(page, mock);
  await page.goto("/?page=notes");
  const header = page.getByRole("banner");
  const sections = page.locator(".transfers-page");
  await expect(sections).toHaveCount(1);
  const layout = () =>
    sections.evaluateAll((cards) =>
      cards.map((card) => {
        const { x, y, width, height } = card.getBoundingClientRect();
        return { x, y, width, height };
      }),
    );
  // The empty vault resolves after the transfer form mounts. Wait for the
  // locked form and its height transition before measuring the connection.
  await expect(
    sections.getByRole("button", { name: "Open account to send" }),
  ).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  const panel = sections.getByRole("tabpanel", { name: "Send" });
  await expect
    .poll(() =>
      panel.evaluate(
        (card) =>
          card.getAnimations().length === 0 &&
          card.clientHeight === card.firstElementChild?.clientHeight,
      ),
    )
    .toBe(true);
  const before = await layout();
  await header.getByRole("button", { name: "Connect wallet" }).click();
  await expect(
    header.getByRole("button", { name: "Connecting…" }),
  ).toBeDisabled();
  await expect(sections).toHaveCount(1);
  expect(await layout()).toEqual(before);
  await expect(
    header.getByRole("button", { name: /^MetaMask · 0x04e7…/i }),
  ).toBeVisible();
  expect(await page.evaluate(() => (window as any).__opened)).toEqual([]);
  expect(await page.evaluate(() => sessionStorage.getItem("loads"))).toBe("1");
  await expect(sections).toHaveCount(1);
  expect(await layout()).toEqual(before);
});

test("a disconnected browser wallet can reconnect from the phone header", async ({
  page,
}) => {
  await wallets(page, [["MetaMask", "io.metamask"]]);
  await servePool(page, mock);
  await page.goto("/?page=notes");
  const header = page.getByRole("banner");
  const connect = header.getByRole("button", { name: "Connect wallet" });
  const connected = header.getByRole("button", {
    name: /^MetaMask · 0x04e7…/i,
  });
  await connect.click();
  await expect(connected).toBeVisible();
  await page.setViewportSize({ width: 375, height: 667 });
  await connected.click();
  await expect(header.locator(".wallet-reconnect")).toHaveCount(0);
  await header.getByRole("button", { name: "Disconnect wallet" }).click();
  await expect(connect).toBeInViewport({ ratio: 1 });
  await connect.click();
  await expect(connected).toBeVisible();
});

test("the wallet chooser closes with Escape and connects nothing", async ({
  page,
}) => {
  await wallets(page, [
    ["Brave Wallet", "com.brave.wallet"],
    ["MetaMask", "io.metamask"],
  ]);
  await servePool(page, mock);
  await page.goto("/?page=notes");
  const trigger = page
    .getByRole("banner")
    .getByRole("button", { name: "Connect wallet" });
  await trigger.click();
  await expect(
    page.getByRole("menu", { name: "Choose a wallet" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu", { name: "Choose a wallet" })).toHaveCount(
    0,
  );
  await expect(trigger).toBeFocused();
  expect(
    await page.evaluate(() => (window as any).__connected),
  ).toBeUndefined();
});
