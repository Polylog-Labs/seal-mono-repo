import { SEAL_POOL_ABI } from "@seal-pool/sdk";
import { ZeroAddress, ZeroHash } from "ethers";
import { expect, test, type Locator, type Page } from "./fixtures/test";
import { Interface, toBeHex, zeroPadValue } from "ethers";
import config from "../test-support/fork-deployment.ts";
import { serveAaveRates } from "./public-rates-fixture";
import { serveSwapQuotes } from "./swap-quote-fixture";

/** The Shield page with a day of pool activity (fixtures/shield-timing.tsx); `case` picks the account's. */
const fixture = (view: string) =>
  `/e2e/fixtures/shield-timing.html?case=${view}`;
const viewports = [
  ["desktop", { width: 1440, height: 1000 }],
  ["phone", { width: 390, height: 900 }],
] as const;

const guidance = (page: Page) =>
  page.getByRole("region", { name: "Withdrawal privacy" });

/** Each bar: what it says, its value and goal, and how much of it is drawn. */
const meters = (panel: Locator) =>
  panel.getByRole("meter").evaluateAll((list) =>
    list.map((meter) => ({
      label: meter.getAttribute("aria-label"),
      text: meter.getAttribute("aria-valuetext"),
      now: Number(meter.getAttribute("aria-valuenow")),
      max: Number(meter.getAttribute("aria-valuemax")),
      drawn: parseFloat((meter.firstElementChild as HTMLElement).style.width),
    })),
  );

const ANY_TIME =
  "You can withdraw at any time. Waiting is only for your privacy.";

/**
 * The badge, the card's line and the bars tell one story, with a number on every bar. Short of a
 * good time, the card says beside the button that the wait is advice.
 */
async function expectConsistent(page: Page) {
  const panel = guidance(page);
  const badge = (await panel.locator(".shield-pill").textContent())!;
  await expect(page.locator(".shield-timing-inline > span")).toHaveText(badge);
  await expect(page.locator(".shield-timing-inline > small")).toHaveText(
    badge === "Strong privacy" ? [] : [ANY_TIME],
  );
  await expect(panel).not.toContainText("—");
  const bars = await meters(panel);
  expect(bars.length).toBeGreaterThan(0);
  for (const bar of bars)
    expect(bar.drawn).toBeCloseTo(Math.min(100, (bar.now / bar.max) * 100), 1);
  expect(badge === "Strong privacy").toBe(
    bars.every((bar) => bar.now >= bar.max),
  );
  return bars;
}

async function open(
  page: Page,
  view: string,
  viewport: (typeof viewports)[number][1],
) {
  await page.setViewportSize(viewport);
  await page.goto(fixture(view));
  await expect(guidance(page)).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Pool activity" }).last(),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Unshield" }).click();
  await expect(guidance(page)).toBeVisible();
}

/** Nothing runs off the side of a phone. */
async function expectFits(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  const box = (await guidance(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
}

for (const [name, viewport] of viewports) {
  test(`USDC received as a payment, no deposit: counts from when it arrived (${name})`, async ({
    page,
  }) => {
    await open(page, "received", viewport);
    const panel = guidance(page);
    const bars = await expectConsistent(page);
    expect(bars.map((bar) => [bar.label, bar.text])).toEqual([
      ["New notes since your last USDC arrived", "5 of 20"],
      ["Time since it arrived", "4 h of 24 h"],
    ]);
    await expect(panel.locator(".shield-pill")).toHaveText(
      "Getting more private",
    );
    await expect(panel.locator(".shield-advice")).toHaveText(
      "For a more private withdrawal, wait for about 15 more notes and 20 more hours.",
    );
    await expect(panel.locator(".shield-fineprint")).toHaveText(
      "Each USDC deposit or private action counts: a withdrawal shows its asset, so any of them could be where it came from.",
    );
    // Private rows read as on the Activity page: a lock, the amount hidden.
    const row = panel.locator(".shield-events li").first();
    await expect(row).toContainText("Private action");
    await expect(row).toContainText("Hidden");
    await expect(row.locator(".shield-event-icon svg.lucide-lock")).toHaveCount(
      1,
    );
    await expect(panel.locator("svg.lucide-eye-off")).toHaveCount(0);
    if (name === "phone") await expectFits(page);
  });

  test(`your own deposit a day and more ago: a good time, both bars full (${name})`, async ({
    page,
  }) => {
    await open(page, "deposit", viewport);
    const panel = guidance(page);
    const bars = await expectConsistent(page);
    expect(bars.map((bar) => [bar.label, bar.text])).toEqual([
      ["New notes since your USDC deposit", "24 of 20"],
      ["Time since your deposit", "30 h of 24 h"],
    ]);
    await expect(panel.locator(".shield-pill")).toHaveText("Strong privacy");
    await expect(panel.locator(".shield-advice")).toHaveText(
      "If you want to withdraw, privacy is strong now: the wallet you withdraw to is hard to link to the one you deposited from.",
    );
    // The badge says what it measures and that it is no guarantee.
    await panel
      .locator(".shield-pill")
      .getByRole("button", { name: "What withdrawal privacy means" })
      .click();
    const tip = page.getByRole("tooltip");
    await expect(tip).toContainText(
      "The USDC deposits and private actions since your USDC deposit.",
    );
    await expect(tip).toContainText("An estimate, not a guarantee.");
    await page.keyboard.press("Escape");
    if (name === "phone") await expectFits(page);
  });
}

test("a deposit 3 hours ago: waiting is advice, both bars show how far there is to go, and the withdrawal goes ahead", async ({
  page,
}) => {
  await open(page, "recent", viewports[0][1]);
  const panel = guidance(page);
  const bars = await expectConsistent(page);
  expect(bars.map((bar) => [bar.label, bar.text])).toEqual([
    ["New notes since your USDC deposit", "4 of 20"],
    ["Time since your deposit", "3 h of 24 h"],
  ]);
  await expect(panel.locator(".shield-pill")).toHaveText(
    "More privacy if you wait",
  );
  await expect(panel.locator(".shield-advice")).toHaveText(
    "For a more private withdrawal, wait for about 16 more notes and 21 more hours.",
  );
  // The advice holds nothing back: with an amount and a wallet the button works.
  const card = page.locator(".shield-card");
  const withdraw = card.getByRole("button", { name: "Unshield", exact: true });
  await expect(withdraw).toBeDisabled();
  await card.getByLabel("Amount").fill("250");
  await card.getByText("Choose a wallet").click();
  await card.getByRole("button", { name: "Another address" }).click();
  await card
    .getByLabel("Wallet address", { exact: true })
    .fill("0x000000000000000000000000000000000000dEaD");
  await card.getByRole("button", { name: "Use", exact: true }).click();
  await expect(panel.locator(".shield-pill")).toHaveText(
    "More privacy if you wait",
  );
  await expect(withdraw).toBeEnabled();
  await withdraw.click();
  await expect(page.locator("body")).toHaveAttribute(
    "data-withdrawal",
    "250 USDC to 0x000000000000000000000000000000000000dEaD",
  );
});

test("nothing on record: the pool's last 24 hours, as one bar with its number", async ({
  page,
}) => {
  await open(page, "unknown", viewports[1][1]);
  const panel = guidance(page);
  const bars = await expectConsistent(page);
  expect(bars.map((bar) => [bar.label, bar.text])).toEqual([
    ["New notes in the last 24 h", "24 of 20"],
  ]);
  await expect(panel.locator(".shield-pill")).toHaveText("Strong privacy");
  await expect(panel.locator(".shield-advice")).toHaveText(
    "No record of when your USDC arrived, so this goes by the pool’s last 24 hours.",
  );
  // Another asset with no balance says so instead.
  await page.getByRole("button", { name: "Shield asset" }).click();
  await page.getByRole("option", { name: /WETH/ }).click();
  await expect(panel.locator(".shield-advice")).toHaveText(
    "No WETH here yet, so this goes by the pool’s last 24 hours.",
  );
  await expectConsistent(page);
  await expectFits(page);
});

test("before pool activity is read: no verdict, no bars", async ({ page }) => {
  await open(page, "loading", viewports[1][1]);
  const panel = guidance(page);
  await expect(panel.locator(".shield-pill")).toHaveText("Checking activity");
  await expect(page.locator(".shield-timing-inline > span")).toHaveText(
    "Checking activity",
  );
  await expect(panel.getByRole("meter")).toHaveCount(0);
  await expect(panel.locator(".shield-advice")).toHaveText(
    "This fills in once the pool’s activity has loaded.",
  );
  // Placeholders hold the meter's and the activity list's places while they load.
  await expect(panel.locator(".shield-skeleton-meter")).toBeVisible();
  await expect(panel.locator(".shield-skeleton-stat")).toHaveCount(3);
  await expect(
    panel.locator(".shield-events li .shield-skeleton-title").first(),
  ).toBeVisible();
  await expect(panel.locator(".shield-stats")).not.toContainText("0");
  await expectFits(page);
  await panel.screenshot({
    path: test.info().outputPath("withdrawal-privacy-loading.png"),
  });
});

/*
 * Through the app itself, with no account open: the page reads the pool's
 * latest events through the RPC and judges by the pool's pace. 40 transactions
 * in the last hour, more than the activity feed lists, all counted.
 */
const EVENTS = new Interface(SEAL_POOL_ABI);
const head = 11_800_000;
const pool = config.pool;
const usdc = config.walletDeployment.positions.find(
  (p) => p.symbol === "USDC",
)!;
const someone = "0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6";
let n = 0;
const log = (block: number, fragment: string, args: unknown[]) => {
  const { data, topics } = EVENTS.encodeEventLog(fragment, args);
  n++;
  return {
    address: pool,
    topics,
    data,
    blockNumber: toBeHex(block),
    blockHash: zeroPadValue(toBeHex(block), 32),
    transactionHash: zeroPadValue(toBeHex(5000 + n), 32),
    transactionIndex: "0x0",
    logIndex: toBeHex(n),
    removed: false,
  };
};
const logs = [
  ...Array.from({ length: 6 }, (_, i) =>
    log(head - 280 + i * 40, "Deposit", [
      usdc.id,
      toBeHex(BigInt(100 + i), 32),
      0n,
      1000_000000n,
      1n,
      zeroPadValue(toBeHex(i + 1), 32),
    ]),
  ),
  ...Array.from({ length: 30 }, (_, i) =>
    log(head - 290 + i * 9, "Transact", [
      ZeroHash,
      ZeroHash,
      toBeHex(BigInt(i), 32),
      ZeroHash,
      ZeroHash,
      BigInt(i),
      ZeroHash,
      ZeroHash,
    ]),
  ),
  ...Array.from({ length: 4 }, (_, i) =>
    log(head - 200 + i * 30, "Payout", [
      usdc.id,
      1n,
      250_000000n,
      someone,
      ZeroAddress,
      0n,
    ]),
  ),
].sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber));

test("in the app, without an account: the pool's pace from every event read", async ({
  page,
}) => {
  await page.route(/\/(?:local|testnet)-config\.json(?:\?|$)/, (route) =>
    route.fulfill({ json: config }),
  );
  await page.route("**/api/market?*", (route) =>
    route.fulfill({ json: { rates: [], prices: {} } }),
  );
  await serveAaveRates(page);
  await serveSwapQuotes(page);
  const blockOf = (tag: string) =>
    tag === "latest" ? head : tag === "finalized" ? head - 64 : Number(tag);
  const answer = (call: { id: number; method: string; params: string[] }) => {
    const now = Math.floor(Date.now() / 1000);
    const result =
      call.method === "eth_chainId"
        ? toBeHex(config.chainId)
        : call.method === "eth_blockNumber"
          ? toBeHex(head)
          : call.method === "eth_getBlockByNumber"
            ? {
                number: toBeHex(blockOf(call.params[0])),
                hash:
                  blockOf(call.params[0]) === config.rpcPolicy.checkpoint.number
                    ? config.rpcPolicy.checkpoint.hash
                    : zeroPadValue(toBeHex(blockOf(call.params[0])), 32),
                parentHash: zeroPadValue("0x00", 32),
                timestamp: toBeHex(now),
                gasLimit: "0x1c9c380",
                gasUsed: "0x0",
                baseFeePerGas: "0x1",
                miner: someone,
                extraData: "0x",
                difficulty: "0x0",
                nonce: "0x0000000000000000",
                transactions: [],
              }
            : call.method === "eth_getLogs"
              ? logs.filter((log) => {
                  const filter = call.params[0] as unknown as {
                    fromBlock: string;
                    toBlock: string;
                  };
                  const height = Number(log.blockNumber);
                  return (
                    height >= blockOf(filter.fromBlock) &&
                    height <= blockOf(filter.toBlock)
                  );
                })
              : null;
    return { jsonrpc: "2.0", id: call.id, result };
  };
  for (const rpc of [config.rpcUrl, ...config.rpcFallbacks, "**/api/*rpc*"])
    await page.route(rpc, (route) => {
      const body = route.request().postDataJSON();
      return route.fulfill({
        json: Array.isArray(body) ? body.map(answer) : answer(body),
      });
    });
  await page.route(`${config.relayerUrl}/**`, (route) =>
    route.fulfill({ status: 503, json: { error: "Offline fixture" } }),
  );
  await page.goto("/?page=status");
  await page
    .getByRole("button", { name: "Shield", exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Unshield" }).click();
  const panel = guidance(page);
  const stats = panel.locator("dl.shield-stats");
  await expect(stats.getByRole("term")).toHaveText([
    "deposits",
    "private",
    "withdrawals",
  ]);
  await expect(stats.getByRole("definition")).toHaveText(["6", "30", "4"], {
    timeout: 20_000,
  });
  await expect(stats.locator(":scope > :not(div)")).toHaveCount(0);
  await expect(stats.locator(":scope > div > dt + dd")).toHaveCount(3);
  const bars = await expectConsistent(page);
  expect(bars.map((bar) => [bar.label, bar.text])).toEqual([
    ["New notes in the last 24 h", "36 of 20"],
  ]);
  await expect(panel.locator(".shield-pill")).toHaveText("Strong privacy");
  await expect(panel.locator(".shield-advice")).toHaveText(
    "No USDC here yet, so this goes by the pool’s last 24 hours.",
  );
  // Each listed event links its transaction on the explorer, in a new tab.
  const list = panel.locator(".shield-events");
  const link = list
    .getByRole("link", {
      name: /^Private action 0x[0-9a-f]{6}…[0-9a-f]{6} on Etherscan$/,
    })
    .first();
  await expect(link).toHaveAttribute(
    "href",
    /^https:\/\/sepolia\.etherscan\.io\/tx\/0x[0-9a-f]{64}$/,
  );
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await expect(list.locator("li a.shield-event-link")).toHaveCount(
    await list.locator("li").count(),
  );
});

test("the deposit's assets: the wallet's own first, by value, with their balances", async ({
  page,
}) => {
  await page.goto(`${fixture("received")}&wallet`);
  const card = page.locator(".shield-card");
  await expect(card).toContainText("Wallet: $25.00");
  await card.getByRole("button", { name: "Shield asset" }).click();
  const listbox = page.getByRole("listbox", { name: "Shield asset" });
  await expect(listbox.locator(".token-option-name strong")).toHaveText([
    "WETH",
    "DAI",
    "USDC",
    "USDT",
  ]);
  await expect(listbox.locator(".token-select-balance strong")).toHaveText([
    "0.5 ETH",
    "30 DAI",
    "25 USDC",
  ]);
  await listbox.getByRole("option", { name: /^WETH/ }).click();
  // Paid with ETH: the balance says so, and no Max would leave nothing for gas.
  await expect(card).toContainText("Wallet: 0.5 ETH");
  await expect(card.getByRole("button", { name: "MAX" })).toHaveCount(0);
  // A withdrawal lists the assets as before.
  await page.getByRole("tab", { name: "Unshield" }).click();
  await card.getByRole("button", { name: "Shield asset" }).click();
  await expect(listbox.locator(".token-option-name strong")).toHaveText([
    "USDC",
    "USDT",
    "WETH",
    "DAI",
  ]);
});
