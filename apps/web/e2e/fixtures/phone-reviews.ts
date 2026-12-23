import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "../../src/files";
import { rfqTradeHash } from "@seal-pool/sdk/stark";
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { AbiCoder, Wallet, id } from "ethers";
import relayInfo from "../../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json" with { type: "json" };
import transferQuote from "../../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-transfer.json" with { type: "json" };
import withdrawalQuote from "../../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-withdraw.json" with { type: "json" };
import makers from "../../../../scripts/tests/fixtures/relayer-wire/hash-based/rfq-makers.json" with { type: "json" };
import rfqQuote from "../../../../scripts/tests/fixtures/relayer-wire/hash-based/rfq-quote.json" with { type: "json" };
import mock from "../../test-support/fork-deployment.ts";
import {
  installPool,
  layerPoolRpc,
  rpcUrl,
  type PoolConfig,
} from "./seal-pool";
import { openAssetAction, openPage, unlockAccount } from "./account-setup";
import { FIXTURE_PASSWORD } from "./account-access";
import { fundedSealPool } from "./funded-pool";
import { navigateMobile } from "../mobile-navigation";
import { testXWingKey } from "../../test-support/xwing-key";

/**
 * On phones, Back and the primary action stay within reach above the tab bar.
 * Back returns to the ticket or form with its original entries intact.
 *
 * The mock Sepolia pool behind an intercepted RPC, holding 25 USDC of the account's; a relayer that
 * quotes every operation; a maker that answers private quotes; a wallet that never signs. Nothing is
 * submitted: each test stops once the action's progress shows.
 */
const RELAYER = "https://intent.sealpool.app";
const KEY = testXWingKey("49");
const deployment = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: KEY,
} as unknown as PoolConfig;
const position = (symbol: string, mode: "idle" | "aave") =>
  mock.walletDeployment.positions.find(
    (p) => p.symbol === symbol && p.mode === mode,
  )!;
const coder = AbiCoder.defaultAbiCoder();
const selector = (signature: string) => id(signature).slice(0, 10);

/** Phones the reviews must fit: iPhone 13 and 14, SE, and Pro Max. */
export const PHONES = [
  { width: 390, height: 844 },
  { width: 375, height: 667 },
  { width: 430, height: 932 },
];

/** The test desk's idle stablecoins: it trades USDC and USDT, either way. */
const DESK_PAIRS = (() => {
  const idle = mock.sealPool!.positions.filter(
    (p) => p.mode === "idle" && (p.symbol === "USDC" || p.symbol === "USDT"),
  );
  return idle.flatMap((sell) =>
    idle
      .filter((buy) => buy.id !== sell.id)
      .map((buy) => ({ sellPosition: sell.id, buyPosition: buy.id })),
  );
})();

/** The relayer's one desk, as the wire lists it, quoting the stablecoin pairs. */
function deskListing() {
  const [desk] = makers.body.makers;
  return { makers: [{ ...desk, pairs: DESK_PAIRS }] };
}

/**
 * The desk's quote for `request`: 1.0005 of the bought token for each one sold (both have six
 * decimals and idle shares are token units), with the note commitments and trade hash the app
 * checks (hosted-rfq.ts), from the page's prover.
 */
async function deskQuote(
  page: Page,
  request: {
    sellPosition: string;
    buyPosition: string;
    sellShares: string;
    takerPrecommitment: string;
  },
  deadline: string,
) {
  const { makerPrecommitment, nonce } = rfqQuote.body;
  const buyShares = String((BigInt(request.sellShares) * 10_005n) / 10_000n);
  // The page's own prover, as the app loads it.
  const [makerNote, takerNote] = await page.evaluate(
    async (legs) => {
      const modulePath = "/src/stark-prover.ts";
      const { loadHelpers } = await import(/* @vite-ignore */ modulePath);
      const helpers = await loadHelpers();
      return legs.map(([position, shares, pre]) =>
        helpers.noteCommitment(position, shares, pre),
      ) as [string, string];
    },
    [
      [request.sellPosition, request.sellShares, makerPrecommitment],
      [request.buyPosition, buyShares, request.takerPrecommitment],
    ],
  );
  const adapter = mock.sealPool!.rfqAdapter!;
  return {
    ...rfqQuote.body,
    ...request,
    adapter,
    chainId: String(mock.chainId),
    buyShares,
    // Already taken from the price, in bought shares, as intent-service-rs's maker reports them.
    costs: { networkShares: "2000", spreadShares: "3000" },
    deadline,
    validUntil: deadline,
    makerNote,
    takerNote,
    tradeHash: rfqTradeHash(BigInt(mock.chainId), adapter, {
      makerNote,
      takerNote,
      deadline: BigInt(deadline),
      nonce,
    }),
  };
}

async function relayer(page: Page) {
  const common = {
    chainId: String(mock.chainId),
    pool: mock.pool,
    submissionKey: KEY,
  };
  await page.route(`${RELAYER}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const deadline = String(Math.floor(Date.now() / 1000) + 120);
    if (path === "/relay/info")
      return route.fulfill({ json: { ...relayInfo.body, ...common } });
    if (path === "/relay/rfq/makers")
      return route.fulfill({ json: deskListing() });
    // The order book the relayer lists (seal-market.ts): open, and empty.
    if (path === "/relay/intents" && route.request().method() === "GET")
      return route.fulfill({
        json: {
          chainId: String(mock.chainId),
          adapter: mock.sealPool!.intentAdapter,
          intents: [],
          next: "",
        },
      });
    if (path === "/relay/quote") {
      const request = route.request().postDataJSON();
      // A conversion pays its fee publicly, as a withdrawal does: no fee note.
      const quote =
        request.operation === "withdraw" || request.operation === "convert"
          ? withdrawalQuote.body
          : transferQuote.body;
      return route.fulfill({
        json: {
          ...quote,
          ...common,
          operation: request.operation,
          deadline,
          feePosition: request.feePosition,
          newRoot: Boolean(request.newRoot),
        },
      });
    }
    if (path === "/relay/rfq/quote")
      return route.fulfill({
        json: await deskQuote(page, route.request().postDataJSON(), deadline),
      });
    // This relayer sponsors no deposits, as intent-service-rs answers: the deposit falls back to the wallet.
    if (path === "/relay/deposits/quote")
      return route.fulfill({
        status: 404,
        json: {
          error: "deposits_off",
          message: "This relayer does not sponsor deposits.",
        },
      });
    return route.fulfill({ status: 404 });
  });
}

/**
 * What the pool fixture leaves unanswered: the intent adapter's fee, the vaults' share price, and
 * the test market's quoter, which prices every pair 1:1 less 0.1%.
 */
async function chain(page: Page) {
  const quoteExactInputSingle = selector(
    "quoteExactInputSingle((address,address,uint256,uint24,uint160))",
  );
  layerPoolRpc(page, (q) => {
    const data: string =
      q.method === "eth_call" ? (q.params[0]?.data ?? "") : "";
    const answer = (result: string) => ({ jsonrpc: "2.0", id: q.id, result });
    if (data.startsWith(selector("feeBps()")))
      return answer(coder.encode(["uint256"], [0n]));
    if (data.startsWith(selector("convertToAssets(uint256)"))) {
      const [shares] = coder.decode(["uint256"], "0x" + data.slice(10));
      return answer(coder.encode(["uint256"], [shares / 10n ** 6n]));
    }
    if (data.startsWith(quoteExactInputSingle)) {
      const [[, , amountIn]] = coder.decode(
        ["tuple(address,address,uint256,uint24,uint160)"],
        "0x" + data.slice(10),
      );
      return answer(
        coder.encode(
          ["uint256", "uint160", "uint32", "uint256"],
          [(amountIn * 999n) / 1000n, 0n, 1n, 100_000n],
        ),
      );
    }
    if (q.method === "eth_gasPrice" || q.method === "eth_maxPriorityFeePerGas")
      return answer("0x3b9aca00");
    return undefined;
  });
}

/**
 * A browser wallet on Sepolia: it reads through the pool's (intercepted) node and never answers a
 * signature or a transaction, so a deposit stays at its wallet step.
 */
export async function browserWallet(context: BrowserContext) {
  const address = new Wallet("0x" + "3c".repeat(32)).address;
  await context.addInitScript(
    ({ address, rpcUrl }) => {
      const reads = new Set([
        "eth_call",
        "eth_getBalance",
        "eth_blockNumber",
        "eth_getBlockByNumber",
        "eth_estimateGas",
        "eth_gasPrice",
        "eth_maxPriorityFeePerGas",
        "eth_getTransactionCount",
        "eth_getCode",
      ]);
      const provider = {
        isMetaMask: true,
        on: () => {},
        removeListener: () => {},
        request: async ({
          method,
          params = [],
        }: {
          method: string;
          params?: unknown[];
        }) => {
          if (method === "eth_accounts" || method === "eth_requestAccounts")
            return [address];
          if (method === "eth_chainId") return "0xaa36a7";
          if (method === "net_version") return "11155111";
          if (method === "wallet_switchEthereumChain") return null;
          if (reads.has(method)) {
            const response = await fetch(rpcUrl, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            });
            const body = await response.json();
            if (body.error) throw new Error(body.error.message);
            return body.result;
          }
          // Signatures and transactions wait for a person who never comes.
          return new Promise(() => {});
        },
      };
      Object.defineProperty(window, "ethereum", { value: provider });
    },
    { address, rpcUrl },
  );
}

/**
 * An unlocked account holding 25 USDC, idle unless an Aave rate is supplied. By default its
 * recovery file has been checked. With `openOrder`, it also has one open limit order, of
 * 5 USDC for USDT, in its Open orders (fixtures/funded-account.ts).
 */
export async function fundedAccount(
  page: Page,
  {
    openOrder = false,
    incomingDocument = false,
    aaveAprBps,
    recoveryChecked = true,
  }: {
    openOrder?: boolean;
    incomingDocument?: boolean;
    aaveAprBps?: number;
    recoveryChecked?: boolean;
  } = {},
) {
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: {
        quotes: {
          USDC: { usd: 1, updatedAt: Date.now() },
          USDT: { usd: 1, updatedAt: Date.now() },
        },
      },
    }),
  );
  await page.route("https://data-api.binance.vision/**", (route) =>
    route.abort(),
  );
  await relayer(page);
  await installPool(page, deployment);
  const commitment = await page.evaluate(
    async ({
      config,
      position,
      shares,
      recoveryChecked,
      order,
      incomingDocument,
    }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture, paymentDocumentFixture } = await import(
        /* @vite-ignore */ path
      );
      if (incomingDocument)
        return paymentDocumentFixture(config, position, shares);
      return fundedAccountFixture(
        config,
        position,
        shares,
        recoveryChecked,
        order,
      );
    },
    {
      incomingDocument,
      config: { ...deployment, rpcUrl },
      position: position("USDC", aaveAprBps === undefined ? "idle" : "aave").id,
      shares: aaveAprBps === undefined ? "25000000" : "25000000000000",
      recoveryChecked,
      order: openOrder
        ? {
            buyPosition: position("USDT", "idle").id,
            sellShares: "5000000",
            receive: "4990000",
          }
        : undefined,
    },
  );
  // The orders layout test places a second limit order without a connected wallet.
  // Its funds must already have a committed root to reach the proof panel.
  const pool = await fundedSealPool(
    page,
    deployment,
    BigInt(commitment),
    undefined,
    {
      committed: openOrder,
      aaveAprBps,
    },
  );
  await chain(page);
  await page.reload();
  if (incomingDocument) {
    await expect(
      page
        .getByText("Open your account to import this payment.")
        .or(page.locator(".account-lock")),
    ).toBeVisible();
    await expect(page.locator("html")).not.toHaveAttribute("data-consumed");
  }
  await unlockAccount(page, FIXTURE_PASSWORD);
  if (incomingDocument) return pool;
  await expect(page.getByTestId("private-balance")).toHaveText(/^\$25\.00/);
  return pool;
}

/** The shell's dock: on a phone, a page of its own in the page's place. */
const dock = (page: Page) => page.locator(".app-body > aside.side-dock");

/** A panel in the dock, such as a review. */
export const reviewPanel = (page: Page, title: string) =>
  dock(page).getByRole("dialog", { name: title });

/**
 * A button as a thumb finds it: on screen, below the header, above the bottom navigation (and an
 * open keyboard, `keyboard` px tall), and the element under its centre is the button itself.
 */
export async function inReach(button: Locator, where: string, keyboard = 0) {
  await expect(button, where).toBeVisible();
  const spot = await button.evaluate((element, covered) => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    );
    const nav = document.querySelector(".mobile-nav");
    // A phone review replaces the toolbar with a page bar containing Back.
    const pageBar = element
      .closest(".dock-panel")
      ?.querySelector(".panel-page-bar");
    const header = pageBar ?? document.querySelector(".app-shell .topbar");
    return {
      top: box.top,
      bottom: box.bottom,
      ceiling:
        header && getComputedStyle(header).visibility !== "hidden"
          ? header.getBoundingClientRect()[
              header.contains(element) ? "top" : "bottom"
            ]
          : 0,
      floor: Math.min(
        nav && getComputedStyle(nav).display !== "none"
          ? nav.getBoundingClientRect().top
          : innerHeight,
        innerHeight - covered,
      ),
      onTop: element.contains(hit),
    };
  }, keyboard);
  expect(spot.top, `${where}: below the header`).toBeGreaterThanOrEqual(
    spot.ceiling,
  );
  expect(
    spot.bottom,
    `${where}: above the bottom navigation`,
  ).toBeLessThanOrEqual(spot.floor);
  expect(spot.onTop, `${where}: nothing covers it`).toBe(true);
}

/** Scrolls the dock (the review's page on a phone) to `to`: its top, or its end. */
const scrollDock = (page: Page, to: "top" | "end") =>
  dock(page).evaluate((element, to) => {
    element.scrollTop = to === "top" ? 0 : element.scrollHeight;
  }, to);

/** The page's Back button or a desktop panel's close button. */
export const closeButton = (review: Locator) =>
  review.getByRole("button", { name: /^(Back|Close dialog)$/ });

/** A second way to return to the form would duplicate the header action. */
export const noCancel = (review: Locator) =>
  expect(
    review.getByRole("button", { name: /^(Cancel|Edit details)$/ }),
  ).toHaveCount(0);

/**
 * Both the primary action and Back stay in reach at either end of a phone review.
 */
async function reviewInReach(
  page: Page,
  review: Locator,
  primary: string | RegExp,
  phones = PHONES,
) {
  const confirm = review.getByRole("button", { name: primary });
  const close = closeButton(review);
  for (const phone of phones) {
    await page.setViewportSize(phone);
    const size = `${phone.width}x${phone.height}`;
    for (const at of ["top", "end"] as const) {
      await scrollDock(page, at);
      await inReach(confirm, `${size}, ${at}: the primary action`);
      await inReach(close, `${size}, ${at}: Back`);
    }
  }
}

/** A tap (a click without touch) on the review's primary, once a first recipient is checked. */
async function tapPrimary(
  review: Locator,
  primary: string | RegExp,
  touch: boolean,
) {
  const confirm = review.getByRole("button", { name: primary });
  // The review opens at once; its primary action shows once what it reads is in.
  await expect(confirm).toBeVisible({ timeout: 60_000 });
  // A first payment to an address is confirmed once it has been checked.
  const checked = review.getByRole("checkbox", { name: /^I checked/ });
  if (await checked.count()) {
    await inReach(checked, "the recipient check");
    await (touch ? checked.tap() : checked.check());
  }
  await expect(confirm).toBeEnabled();
  await (touch ? confirm.tap() : confirm.click());
}

/** The action started: the review gives way to its progress. */
const started = (page: Page) =>
  expect(
    dock(page).getByRole("region", { name: "Transaction progress" }),
  ).toBeVisible();

export async function connectOnShield(page: Page) {
  await openPage(page, "Shield");
  // On a phone the connection button is on the Shield card itself.
  const header = page
    .getByRole("banner")
    .getByRole("button", { name: "Connect wallet" });
  await (
    (await header.isVisible())
      ? header
      : page.getByRole("main").getByRole("button", { name: "Connect wallet" })
  )
    .first()
    .click();
  await expect(
    page.getByRole("banner").getByRole("button", { name: /MetaMask ·/ }),
  ).toBeVisible();
}

/** The Swap page's ticket on a phone, with `amount` USDC to sell for USDT. */
async function swapTicket(
  page: Page,
  tab: "Swap" | "Limit" | "Private quotes",
  amount: string,
) {
  await navigateMobile(page, "Swap");
  const ticket = page.locator(".swap-page-ticket");
  await ticket.getByRole("button", { name: tab, exact: true }).click();
  await ticket.getByLabel("Swap amount", { exact: true }).fill(amount);
  return ticket;
}

/** The Swap page's ticket, after returning from review. */
const swapPage = (page: Page) => page.locator(".swap-page-ticket");

/**
 * Each action's review, opened on a phone; its primary action; and, after tapping Back, the
 * ticket or form it came from with what was entered still there (`kept`), which opens it again.
 */
const actions: Record<
  string,
  {
    open: (page: Page) => Promise<Locator>;
    primary: string | RegExp;
    kept: (page: Page) => Promise<Locator>;
  }
> = {
  "market swap": {
    async open(page) {
      const ticket = await swapTicket(page, "Swap", "10");
      await expect(ticket.getByLabel("Estimated swap output")).toHaveText(
        /^9\.99/,
      );
      await ticket.getByRole("button", { name: "Review swap" }).click();
      return reviewPanel(page, "Review swap");
    },
    primary: "Submit swap",
    async kept(page) {
      await expect(
        swapPage(page).getByLabel("Swap amount", { exact: true }),
      ).toHaveValue("10");
      await swapPage(page).getByRole("button", { name: "Review swap" }).click();
      return reviewPanel(page, "Review swap");
    },
  },
  "private quote": {
    async open(page) {
      const ticket = await swapTicket(page, "Private quotes", "10");
      // The best quote within max slippage opens for review by itself.
      await ticket.getByRole("button", { name: "Get best quote" }).click();
      return reviewPanel(page, "Review trade");
    },
    primary: "Accept quote",
    async kept(page) {
      await expect(
        swapPage(page).getByLabel("Swap amount", { exact: true }),
      ).toHaveValue("10");
      // The quote it showed is still picked.
      await swapPage(page)
        .getByRole("button", { name: "Review trade" })
        .click();
      return reviewPanel(page, "Review trade");
    },
  },
  "limit order": {
    async open(page) {
      // Splitting the 25 USDC note requires a wallet to commit the new root.
      await connectOnShield(page);
      const ticket = await swapTicket(page, "Limit", "10");
      await ticket.getByLabel("Buy amount (minimum receive)").fill("9.9");
      await ticket.getByRole("button", { name: "Review limit order" }).click();
      return reviewPanel(page, "Review limit order");
    },
    primary: "Place limit order",
    async kept(page) {
      await expect(
        swapPage(page).getByLabel("Swap amount", { exact: true }),
      ).toHaveValue("10");
      await expect(
        swapPage(page).getByLabel("Buy amount (minimum receive)"),
      ).toHaveValue("9.9");
      await swapPage(page)
        .getByRole("button", { name: "Review limit order" })
        .click();
      return reviewPanel(page, "Review limit order");
    },
  },
  transfer: {
    async open(page) {
      await navigateMobile(page, "Shielded transfers");
      const card = page.getByRole("tabpanel", { name: "Send" });
      // Someone else's private address.
      const to = paymentAddress({
        spendKeyHash: 123n,
        viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
      });
      await card.getByLabel("To", { exact: true }).fill(to);
      await card.getByLabel("Amount", { exact: true }).fill("5");
      await card.getByRole("button", { name: /^Review transfer/ }).click();
      return reviewPanel(page, "Review reclaimable payment");
    },
    primary: "Confirm transfer",
    async kept(page) {
      // The page's Send card, the send's only form: no second one in the review's place.
      const card = page.getByRole("tabpanel", { name: "Send" });
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(
        card.getByRole("button", { name: "Change recipient" }),
      ).toBeVisible();
      await expect(card.getByLabel("Amount", { exact: true })).toHaveValue("5");
      await card.getByRole("button", { name: /^Review transfer/ }).click();
      return reviewPanel(page, "Review reclaimable payment");
    },
  },
  withdrawal: {
    async open(page) {
      await openAssetAction(page, "USDC", "Unshield");
      const panel = reviewPanel(page, "Unshield");
      await panel.getByLabel("Amount to receive").fill("10");
      await panel.getByText("Choose a wallet").click();
      await panel.getByRole("button", { name: "Another address" }).click();
      await panel
        .getByLabel("Wallet address", { exact: true })
        .fill("0x000000000000000000000000000000000000dEaD");
      await panel.getByRole("button", { name: "Use", exact: true }).click();
      await panel.getByRole("button", { name: "Review unshielding" }).click();
      return reviewPanel(page, "Review unshielding");
    },
    primary: "Confirm unshielding",
    async kept(page) {
      // Back to the Withdraw panel, where the review was.
      const panel = reviewPanel(page, "Unshield");
      await expect(panel.getByLabel("Amount to receive")).toHaveValue("10");
      await expect(panel).toContainText(/dEaD/i);
      await panel.getByRole("button", { name: "Review unshielding" }).click();
      return reviewPanel(page, "Review unshielding");
    },
  },
  "idle to Aave conversion": {
    async open(page) {
      await page.getByRole("button", { name: "Earn yield on USDC" }).click();
      const panel = dock(page).getByRole("dialog");
      await panel.getByRole("button", { name: "MAX" }).click();
      await panel.getByRole("button", { name: "Review conversion" }).click();
      return reviewPanel(page, "Review · Earn with Aave");
    },
    primary: "Generate conversion proof",
    async kept(page) {
      const panel = reviewPanel(page, "Earn with Aave");
      await expect(panel.getByLabel("Amount in USDC")).toHaveValue(/^25/);
      await panel.getByRole("button", { name: "Review conversion" }).click();
      return reviewPanel(page, "Review · Earn with Aave");
    },
  },
};

/** The Deposit panel's review of 10 USDC from the browser wallet, once it is connected. */
async function reviewDeposit(page: Page) {
  const panel = dock(page).getByRole("dialog");
  await expect(
    panel.getByRole("heading", { name: "Shield", exact: true }),
  ).toBeVisible();
  // A USDC deposit starts on the ZK Intent Service when it is reachable: this one is the wallet's.
  await panel.getByRole("radio", { name: /^Wallet/ }).check();
  await panel.getByRole("textbox", { name: "Amount to shield" }).fill("10");
  const connect = panel.getByRole("button", { name: "Connect wallet" });
  if (await connect.isVisible()) await connect.click();
  await panel.getByRole("button", { name: "Review shielding" }).click();
  return reviewPanel(page, "Review shielding");
}

/** Back on the Deposit panel, its 10 USDC still there: its review again. */
async function keptDeposit(page: Page) {
  const panel = reviewPanel(page, "Shield");
  await expect(
    panel.getByRole("textbox", { name: "Amount to shield" }),
  ).toHaveValue("10");
  await panel.getByRole("button", { name: "Review shielding" }).click();
  return reviewPanel(page, "Review shielding");
}

const deposits: typeof actions = {
  "deposit (the Deposit panel)": {
    async open(page) {
      // A funded phone's overview tile opens Shield. The position row
      // opens the detailed panel, with Withdraw selected initially.
      await openAssetAction(page, "USDC", "Unshield");
      await reviewPanel(page, "Unshield")
        .getByRole("tab", { name: "Shield", exact: true })
        .click();
      return reviewDeposit(page);
    },
    primary: "Confirm shielding",
    kept: keptDeposit,
  },
  "deposit (the Shield page)": {
    async open(page) {
      await connectOnShield(page);
      const card = page.locator("main form");
      await card.getByLabel("Amount", { exact: true }).fill("10");
      // The card opens the review itself.
      await card.getByRole("button", { name: "Shield", exact: true }).click();
      return reviewPanel(page, "Review shielding");
    },
    primary: "Confirm shielding",
    // The Deposit panel, in the review's place.
    kept: keptDeposit,
  },
};

/** Every action with a review, by name. */
export const reviewedActions = { ...actions, ...deposits };

/** A funded account with `action`'s review open, at `viewport`, scrolled to its top. */
/** What a review still being prepared shows: a value being read, or its waiting button. */
export const reviewWaits = (review: Locator) =>
  review.locator(".review-pending, .review-pending-button");

export async function openReview(
  page: Page,
  context: BrowserContext,
  action: string,
  viewport: { width: number; height: number },
) {
  test.setTimeout(180_000);
  if (action in deposits || action === "limit order")
    await browserWallet(context);
  await page.setViewportSize(viewport);
  await fundedAccount(page);
  const review = await reviewedActions[action].open(page);
  await expect(review.locator(".funds-review")).toBeVisible({
    timeout: 60_000,
  });
  // It opens at once, and is ready once nothing in it waits any more.
  await expect(reviewWaits(review)).toHaveCount(0, { timeout: 60_000 });
  await scrollDock(page, "top");
  return review;
}

/**
 * Opens `action`'s review on the first of `phones` and checks it on each. Scrolled to its end, a
 * tap on Back returns to the ticket or form with what was entered; from there the review opens
 * again, and a tap on its primary starts the action.
 */
export async function checkReview(
  {
    page,
    context,
    hasTouch,
  }: { page: Page; context: BrowserContext; hasTouch: boolean },
  action: string,
  phones: { width: number; height: number }[],
) {
  const { primary, kept } = reviewedActions[action];
  const shot = (name: string) =>
    page.screenshot({
      path: test.info().outputPath(`${action.replaceAll(" ", "-")}${name}.png`),
    });
  const review = await openReview(page, context, action, phones[0]);
  await shot("");
  await noCancel(review);
  await reviewInReach(page, review, primary, phones);
  // Scrolled to its end on the last phone, the title and Back still at the top.
  await shot("-end");
  const close = closeButton(review);
  await (hasTouch ? close.tap() : close.click());
  await expect(review).toHaveCount(0);
  const again = await kept(page);
  await expect(again.locator(".funds-review")).toBeVisible({
    timeout: 60_000,
  });
  await expect(reviewWaits(again)).toHaveCount(0, { timeout: 60_000 });
  await noCancel(again);
  await scrollDock(page, "top");
  await tapPrimary(again, primary, hasTouch);
  await started(page);
}
