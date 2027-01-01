/**
 * The production app (PositionApp) on the hash-based pool, with real STARK proofs in the browser,
 * against `just dev-fork --maker off` (playwright.fork.config.ts). Two people, each in their own
 * browser context with a real signing wallet (`chainWallet`) and an account made in the UI:
 *
 *  1. Alice deposits ETH (idle and Aave) and USDC (idle and Aave) from her wallet.
 *  2. Alice sends Bob ETH to his private address; Bob opens the payment's link, collects it, and
 *     it is in his balance.
 *  3. Alice withdraws ETH to her wallet.
 *  4. Alice sends a payment link and cancels it.
 *  5. Alice combines her ETH notes into one.
 *  6. Alice moves idle USDC into Aave.
 *  7. A fresh context restores Alice's account from her recovery file and shows her balances.
 *  8. Alice sends Bob a second payment and reclaims it after seven days of fork time.
 *
 * Every page must stay free of uncaught exceptions and unexpected relayer responses.
 */
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { Contract, parseEther } from "ethers";
import { createAccount, restoreAccount } from "../e2e/fixtures/account-setup";
import { chainWallet } from "./fixtures/chain-wallet";
import {
  closeReceipt,
  confirmAndFinish,
  confirmReview,
  dock,
  walletDeposit,
  watchProblems,
} from "./fixtures/app";
import {
  config,
  environment,
  fundedWallet,
  restoreForkClock,
  rpc,
} from "./fixtures/environment";

const seal = config.sealPool as {
  pool: string;
  positions: {
    id: string;
    token: string;
    symbol: string;
    decimals: number;
    mode: "idle" | "aave";
  }[];
};
const positionOf = (symbol: string, mode: "idle" | "aave") =>
  seal.positions.find((p) => p.symbol === symbol && p.mode === mode)!;
const POOL = new Contract(
  seal.pool,
  [
    "function totalShares(uint256) view returns (uint256)",
    "function aTokenOf(address) view returns (address)",
    "function nullifierSpent(bytes32) view returns (bool)",
    "event Transact(bytes32 indexed nf0,bytes32 indexed nf1,bytes32 cm0,bytes32 cm1,bytes32 cm2,uint256 firstIndex,bytes32 memoHash,bytes32 hint)",
    "function commitRoot() returns (bytes32)",
    "event Payout(uint256 indexed positionId,uint256 shares,uint256 assets,address recipient,address relayer,uint256 fee)",
  ],
  rpc,
);

async function person(browser: Browser, tokens: Record<string, string> = {}) {
  const wallet = await fundedWallet(tokens, "20");
  const context = await browser.newContext();
  await chainWallet(context, wallet);
  const page = await context.newPage();
  const problems = watchProblems(page);
  await page.goto("/");
  const { file } = await createAccount(page);
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await expect(
    page.getByRole("button", {
      name: new RegExp(`Test wallet · ${wallet.address.slice(0, 6)}`),
    }),
  ).toBeVisible();
  return { wallet, context, page, recoveryFile: file, problems };
}

const nav = (page: Page, name: string | RegExp) =>
  page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name, exact: typeof name === "string" })
    .click();
const balances = (page: Page) =>
  page.getByRole("region", { name: "Asset balances" });

/** The Overview's Refresh, as a person presses it, until the balances show `text`. */
async function refreshUntil(page: Page, text: string | RegExp) {
  await nav(page, "Overview");
  await expect(async () => {
    await page.getByRole("button", { name: "Refresh balances" }).click();
    await expect(balances(page)).toContainText(text, { timeout: 8_000 });
  }).toPass({ timeout: 180_000 });
}

/** The Send panel on `symbol`, filled for `recipient` (an address) or a link. */
async function send(
  page: Page,
  symbol: string,
  amount: string,
  recipient: string | "link",
) {
  await nav(page, /^(Shielded transfers|Transfers)$/);
  const card = page.getByRole("region", { name: "Private account actions" });
  await expect(card).toBeVisible();
  const chosen = card.getByRole("button", { name: "Transfer asset" });
  if (!(await chosen.innerText()).includes(symbol)) {
    await chosen.click();
    await page
      .getByRole("option", { name: new RegExp(`^${symbol}\\b`) })
      .first()
      .click();
  }
  await expect(chosen).toContainText(symbol);
  const sources = card.getByRole("group", { name: "Send from" });
  if (await sources.isVisible())
    await sources.getByRole("button", { name: /^Idle/ }).click();
  await card.getByRole("textbox", { name: /^Amount/ }).fill(amount);
  await card
    .getByRole("button", {
      name: recipient === "link" ? "As a link" : "To an address",
    })
    .click();
  if (recipient !== "link")
    await card
      .getByRole("textbox", { name: "To", exact: true })
      .fill(recipient);
  await card
    .getByRole("button", { name: /^Review (transfer|payment link)$/ })
    .click();
}

async function receiveAddress(page: Page) {
  await nav(page, /^(Shielded transfers|Transfers)$/);
  await page.getByRole("tab", { name: "Receive", exact: true }).click();
  await page
    .getByRole("button", { name: "My private address", exact: true })
    .click();
  const bobAddress = await page
    .getByRole("textbox", { name: "Your private address", exact: true })
    .inputValue();
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  return bobAddress;
}

test("the production app on the hash-based pool: deposit, pay and collect, withdraw, link, combine, convert, restore", async ({
  browser,
}) => {
  const contexts: BrowserContext[] = [];
  try {
    const alice = await person(browser, { USDC: "5000" });
    const bob = await person(browser);
    contexts.push(alice.context, bob.context);
    await expect(balances(alice.page)).toBeVisible({ timeout: 120_000 });
    await expect(balances(alice.page)).toHaveText(
      "Shield or receive an asset to get started.",
    );

    // 1. Deposits: ETH and USDC, idle and Aave.
    const ethIdle = positionOf("ETH", "idle").id;
    const before = (await POOL.totalShares(ethIdle)) as bigint;
    await walletDeposit(alice.page, "ETH", "1", "idle");
    expect((await POOL.totalShares(ethIdle)) - before).toBe(parseEther("1"));
    await walletDeposit(alice.page, "ETH", "0.5", "aave");
    await walletDeposit(alice.page, "USDC", "1000", "idle");
    await walletDeposit(alice.page, "USDC", "1000", "aave");
    await refreshUntil(alice.page, /ETH/);
    await expect(balances(alice.page)).toContainText("USDC");

    // 2. A payment to Bob's private address; Bob opens its link and collects it.
    await expect(
      bob.page.getByRole("button", { name: "Refresh balances", exact: true }),
    ).toBeVisible({ timeout: 60_000 });
    const bobAddress = await receiveAddress(bob.page);
    // A SEAL address: `SEAL_` and its letters-only checksummed encoding.
    expect(bobAddress).toMatch(/^SEAL_[A-Za-z]+$/);
    await send(alice.page, "ETH", "0.25", bobAddress);
    // A payment to a SEAL address is reclaimable by default, sent now unless batched.
    await confirmAndFinish(
      alice.page,
      /^Review (direct|reclaimable) payment$/,
      /^Confirm (transfer|payment)$/,
      /Payment sent|Transfer sent/,
    );
    const link = await dock(alice.page)
      .locator(".transaction-complete")
      .getByRole("textbox", { name: "Payment link" })
      .inputValue();
    expect(link).toMatch(/#payment=/);
    await closeReceipt(alice.page);

    await nav(alice.page, "Activity");
    const aliceSend = alice.page.getByRole("button", {
      name: /^Private transfer/,
    });
    await expect(aliceSend).toContainText(/To SEAL [0-9a-f]{4}…[0-9a-f]{4}/);
    await expect(aliceSend).toHaveAttribute("aria-expanded", "false");
    await aliceSend.click();
    const aliceDetail = alice.page.locator(
      ".activity-row-details:not([hidden])",
    );
    await expect(
      aliceDetail.getByRole("heading", { name: "Reclaimable send" }),
    ).toBeVisible();
    await expect(aliceDetail.locator("dd")).toContainText(["0.25 ETH"]);
    await aliceSend.click();
    await expect(aliceDetail).toHaveCount(0);
    await expect(aliceSend).toBeFocused();

    await alice.page
      .getByRole("button", { name: "Pool activity", exact: true })
      .click();
    const ownSend = alice.page.getByRole("button", {
      name: /^Private action.*Yours/,
    });
    await expect(ownSend).toContainText("Hidden");
    await ownSend.click();
    await expect(
      aliceDetail.getByRole("heading", { name: "Reclaimable send" }),
    ).toBeVisible();

    await bob.page.goto(link);
    await expect(
      bob.page.getByText("Payment received", { exact: true }).first(),
    ).toBeVisible({ timeout: 120_000 });
    await closeReceipt(bob.page);
    await nav(bob.page, /^(Shielded transfers|Transfers)$/);
    const collect = bob.page.getByRole("region", {
      name: "Collect your payments",
    });
    await expect(collect).toContainText("1 received payment", {
      timeout: 120_000,
    });
    await collect.getByRole("button", { name: "Review collecting" }).click();
    await confirmAndFinish(
      bob.page,
      "Review collecting",
      "Collect payments",
      "Payments collected",
    );
    await closeReceipt(bob.page);
    await refreshUntil(bob.page, /0\.25 ETH|ETH/);

    // 3. A withdrawal of ETH to Alice's own wallet.
    const walletBefore = await rpc.getBalance(alice.wallet.address);
    await nav(alice.page, "Overview");
    await alice.page
      .getByRole("button", { name: "Unshield ETH" })
      .first()
      .click();
    const withdraw = dock(alice.page).getByRole("dialog", { name: "Unshield" });
    await expect(withdraw).toBeVisible();
    await withdraw.getByRole("textbox", { name: /^Amount/ }).fill("0.1");
    await withdraw.getByRole("button", { name: /^To / }).click();
    await withdraw.getByRole("option", { name: /Test wallet/ }).click();
    await withdraw.getByRole("button", { name: "Review unshielding" }).click();
    await confirmAndFinish(
      alice.page,
      "Review unshielding",
      "Confirm unshielding",
      "Unshielding complete",
    );
    await closeReceipt(alice.page);
    expect(
      (await rpc.getBalance(alice.wallet.address)) - walletBefore,
    ).toBeGreaterThan(parseEther("0.09"));

    if (process.env.SEAL_BEFORE_RECOVERY === "1") {
      expect(alice.problems).toEqual([]);
      expect(bob.problems).toEqual([]);
      return;
    }

    // 4. A payment link, then cancelled: its note is split from the rest, then taken back.
    await send(alice.page, "ETH", "0.02", "link");
    await confirmAndFinish(
      alice.page,
      "Review payment link",
      "Create payment link",
      "Payment link ready",
    );
    const claimLink = await dock(alice.page)
      .locator(".transaction-complete")
      .getByRole("textbox", { name: "Payment link" })
      .inputValue();
    expect(claimLink).toMatch(/#claim=/);
    await closeReceipt(alice.page);
    await nav(alice.page, /^(Shielded transfers|Transfers)$/);
    const sent = alice.page.getByRole("region", { name: "Your transfers" });
    await sent.getByRole("button", { name: "Cancel link" }).first().click();
    await confirmAndFinish(
      alice.page,
      "Cancel payment link",
      "Cancel link",
      /Payment taken back|Back in your balance/,
    );
    await closeReceipt(alice.page);

    // 5. Combine Alice's idle ETH notes after funding more than one action can spend.
    await walletDeposit(alice.page, "ETH", "0.1", "idle");
    await walletDeposit(alice.page, "ETH", "0.2", "idle");
    await nav(alice.page, /^(Shielded transfers|Transfers)$/);
    const notes = alice.page.getByRole("region", { name: /notes/i }).first();
    await notes
      .getByRole("button", { name: /^Combine [0-9]+ ETH · Idle notes into 1$/ })
      .click();
    await confirmAndFinish(
      alice.page,
      "Review combining",
      "Combine notes",
      "Notes combined",
    );
    await closeReceipt(alice.page);

    // 6. Idle USDC into Aave.
    const aaveUsdc = positionOf("USDC", "aave").id;
    const sharesBeforeConversion = await POOL.totalShares(aaveUsdc);
    await nav(alice.page, "Overview");
    await balances(alice.page)
      .getByRole("button", { name: "Earn yield on USDC" })
      .click();
    await dock(alice.page)
      .getByRole("button", { name: "Review conversion" })
      .click();
    await confirmAndFinish(
      alice.page,
      /^Review · Earn with Aave$|^Review conversion$/,
      /Generate conversion proof|Confirm conversion/,
      "Conversion complete",
    );
    await closeReceipt(alice.page);
    expect(await POOL.totalShares(aaveUsdc)).toBeGreaterThan(
      sharesBeforeConversion,
    );

    // 7. Restore Alice from her recovery file in a fresh context.
    const fresh = await browser.newContext();
    contexts.push(fresh);
    const restored = await fresh.newPage();
    const restoredProblems = watchProblems(restored);
    await restored.goto("/");
    await restoreAccount(restored, alice.recoveryFile);
    await refreshUntil(restored, /ETH/);
    await expect(balances(restored)).toContainText("USDC");

    expect(alice.problems, "Alice's browser").toEqual([]);
    expect(bob.problems, "Bob's browser").toEqual([]);
    expect(restoredProblems, "Restored account's browser").toEqual([]);
  } finally {
    for (const context of contexts) await context.close();
  }
});

test("an idle withdrawal pays the typed amount to the wallet and charges the fee separately", async ({
  browser,
}) => {
  await withdrawUsdc(browser, "relayer", "idle");
});

test("an Aave USDC withdrawal pays the relayer in underlying tokens", async ({
  browser,
}) => {
  await withdrawUsdc(browser, "relayer");
});

test("an unacknowledged withdrawal stays pending until the proof expires", async ({
  browser,
}) => {
  const alice = await person(browser, { USDC: "100" });
  const { page } = alice;
  try {
    await walletDeposit(page, "USDC", "50", "aave");
    await refreshUntil(page, "USDC");
    const available = balances(page)
      .getByTestId("asset-USDC")
      .locator(".asset-table-number")
      .first();
    // Aave share rounding may cross the displayed cent while the proof expires.
    const fullBalance = /^\$(?:49\.99|50\.00)$/;
    await expect(available).toHaveText(fullBalance);
    let submissions = 0;
    await page.route("**/relay/submit", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      submissions++;
      await route.fulfill({
        status: 503,
        headers: { "Access-Control-Allow-Origin": "*" },
        json: { error: "admission_unavailable" },
      });
    });
    await page
      .getByRole("button", { name: "Unshield USDC", exact: true })
      .click();
    const withdraw = dock(page).getByRole("dialog", { name: "Unshield" });
    await withdraw.getByRole("textbox", { name: /^Amount/ }).fill("7");
    await withdraw.getByRole("button", { name: /^To / }).click();
    await withdraw.getByRole("option", { name: /Test wallet/ }).click();
    await withdraw.getByRole("button", { name: "Review unshielding" }).click();
    // A missing acknowledgement deliberately opens Request status. The
    // success helper treats that dialog as an unexpected refusal.
    await confirmReview(page, "Review unshielding", "Confirm unshielding");
    const status = dock(page).getByRole("dialog", { name: "Request status" });
    await expect(status).toContainText(
      /funds stay pending until it settles or the proof expires at \d/,
      { timeout: 120_000 },
    );
    await expect(dock(page).getByText("admission_unavailable")).toHaveCount(0);
    await expect(
      dock(page).getByRole("button", {
        name: /Try again|Send it from my wallet/,
      }),
    ).toHaveCount(0);
    await dock(page).getByRole("button", { name: "View activity" }).click();
    await refreshUntil(page, /pending/i);
    const pending = balances(page).locator(".asset-pending");
    await expect(pending).toBeVisible();
    await expect(available).not.toHaveText(fullBalance);
    const snapshot = await rpc.send("evm_snapshot", []);
    try {
      await rpc.send("evm_increaseTime", [601]);
      await rpc.send("evm_mine", []);
      await page.getByRole("button", { name: "Refresh balances" }).click();
      await expect(pending).toHaveCount(0);
      await expect(available).toHaveText(fullBalance);
      expect(submissions).toBe(1);
    } finally {
      await restoreForkClock(snapshot);
    }
  } finally {
    await alice.context.close();
  }
});

test("MAX redeems every deposited Aave share and deducts the relay fee once", async ({
  browser,
}) => {
  await withdrawUsdc(browser, "relayer", "aave", "max");
});

test("an Aave USDC withdrawal sent by the wallet pays the full amount to the recipient", async ({
  browser,
}) => {
  await withdrawUsdc(browser, "wallet");
});

async function withdrawUsdc(
  browser: Browser,
  sender: "wallet" | "relayer",
  mode: "idle" | "aave" = "aave",
  amount: "100" | "max" = "100",
) {
  const alice = await person(browser, { USDC: "1000" });
  try {
    const position = positionOf("USDC", mode);
    const usdc = new Contract(
      position.token,
      [
        "function balanceOf(address) view returns(uint256)",
        "event Transfer(address indexed from,address indexed to,uint256 value)",
      ],
      rpc,
    );
    const initialSupply = await POOL.totalShares(position.id);
    await walletDeposit(alice.page, "USDC", "500", mode);
    await refreshUntil(alice.page, "USDC");
    const before = BigInt(await usdc.balanceOf(alice.wallet.address));
    const block = await rpc.getBlockNumber();
    await alice.page
      .getByRole("button", { name: "Unshield USDC", exact: true })
      .click();
    const withdraw = dock(alice.page).getByRole("dialog", { name: "Unshield" });
    if (amount === "max")
      await withdraw.getByRole("button", { name: "MAX", exact: true }).click();
    else await withdraw.getByRole("textbox", { name: /^Amount/ }).fill(amount);
    await withdraw.getByRole("button", { name: /^To / }).click();
    await withdraw.getByRole("option", { name: /Test wallet/ }).click();
    if (sender === "wallet") {
      // Choose the wallet even though the relayer is available.
      const methods = withdraw.getByRole("group", { name: "Submit with" });
      await expect(
        methods.getByRole("radio", { name: /ZK Intent Service/ }),
      ).toBeEnabled();
      await methods.getByRole("radio", { name: /Wallet/ }).check();
    }
    await withdraw.getByRole("button", { name: "Review unshielding" }).click();
    await confirmAndFinish(
      alice.page,
      "Review unshielding",
      "Confirm unshielding",
      "Unshielding complete",
    );
    const payouts = await POOL.queryFilter(
      POOL.filters.Payout(position.id),
      block,
    );
    const payout = payouts.find(
      (event) =>
        POOL.interface.parseLog(event)?.args.recipient === alice.wallet.address,
    );
    expect(payout).toBeDefined();
    const { assets, fee, relayer } = POOL.interface.parseLog(payout!)!.args;
    if (amount === "max") {
      expect(await POOL.totalShares(position.id)).toBe(initialSupply);
      expect(assets).toBeGreaterThan(fee);
    } else {
      // Yield can accrue between review and the mined block.
      expect(assets - fee).toBeGreaterThanOrEqual(100_000000n);
      expect(assets - fee).toBeLessThan(100_001000n);
    }
    expect(BigInt(await usdc.balanceOf(alice.wallet.address)) - before).toBe(
      assets - fee,
    );
    const receipt = await payout!.getTransactionReceipt();
    expect(receipt.status).toBe(1);
    if (sender === "wallet") {
      expect(receipt.from.toLowerCase()).toBe(
        alice.wallet.address.toLowerCase(),
      );
      expect(fee).toBe(0n);
      return;
    }
    expect(fee).toBeGreaterThan(0n);
    expect(receipt.from.toLowerCase()).toBe(environment.executor.toLowerCase());
    if (mode === "idle") {
      expect(assets).toBe(100_000000n + fee);
      return;
    }
    // SealPool._redeemAave withdraws the underlying directly from the reserve
    // to each beneficiary. Neither USDC transfer goes through idle pool funds.
    const reserve = await POOL.aTokenOf(position.token);
    const payments = await usdc.queryFilter(
      usdc.filters.Transfer(reserve, relayer),
      receipt.blockNumber,
      receipt.blockNumber,
    );
    expect(
      payments
        .filter((event) => event.transactionHash === receipt.hash)
        .map((event) => usdc.interface.parseLog(event)!.args.value),
    ).toEqual([fee]);
  } finally {
    await alice.context.close();
  }
}

test("a matured reclaim spends wallet gas when a connected relayer cannot quote", async ({
  browser,
}) => {
  test.skip(
    process.env.SEAL_BEFORE_RECOVERY === "1",
    "The database recovery drill stops after the first relayed actions.",
  );
  const alice = await person(browser);
  try {
    const bob = await person(browser);
    let bobAddress: string;
    try {
      bobAddress = await receiveAddress(bob.page);
    } finally {
      // Closing the recipient prevents its wallet from collecting the test payment.
      await bob.context.close();
    }
    await walletDeposit(alice.page, "ETH", "0.25", "idle");
    await refreshUntil(alice.page, /ETH/);
    const sent = alice.page.getByRole("region", { name: "Your transfers" });
    await send(alice.page, "ETH", "0.05", bobAddress);
    // Reclaimable, the default for a SEAL address: only it can be taken back.
    await confirmAndFinish(
      alice.page,
      "Review reclaimable payment",
      "Confirm transfer",
      /Payment sent|Transfer sent/,
    );
    await closeReceipt(alice.page);
    // A refund names a root committed seven days before. The relayer's keeper commits roots as
    // the pool grows; commit one over the payment now, as it would, before chain time moves on.
    const keeper = (await fundedWallet({}, "1")).connect(rpc);
    await (
      await (POOL.connect(keeper) as Contract).getFunction("commitRoot")()
    ).wait();
    // Keep Alice connected to the relayer. Only quote requests fail, so the reclaim
    // review must switch to her wallet even though the service still advertises itself.
    const relayUrl = environment.relayerUrl.replace(/\/$/, "");
    let quoteAttempts = 0;
    await alice.page.route(relayUrl + "/relay/quote", (route) => {
      quoteAttempts++;
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "Quote unavailable" }),
      });
    });
    const snapshot = await rpc.send("evm_snapshot", []);
    try {
      await rpc.send("evm_increaseTime", [7 * 24 * 3600 + 120]);
      await rpc.send("evm_mine", []);
      await refreshUntil(alice.page, /ETH/);
      await nav(alice.page, /^(Shielded transfers|Transfers)$/);
      await expect(
        sent.getByRole("button", { name: "Reclaim", exact: true }).first(),
      ).toBeVisible({ timeout: 120_000 });
      await sent
        .getByRole("button", { name: "Reclaim", exact: true })
        .first()
        .click();
      await expect(
        alice.page
          .getByRole("dialog", { name: "Review reclaim" })
          .getByText("Paid in ETH by your wallet", { exact: true }),
      ).toBeVisible({ timeout: 60000 });
      expect(quoteAttempts).toBeGreaterThan(0);
      const beforeRefund = await rpc.getBlockNumber();
      const gasWallet = await rpc.getBalance(alice.wallet.address);
      await confirmAndFinish(
        alice.page,
        "Review reclaim",
        "Reclaim payment",
        /Payment taken back|Back in your balance/,
      );
      await closeReceipt(alice.page);
      const spends = await POOL.queryFilter(
        POOL.filters.Transact(),
        beforeRefund + 1,
      );
      const receipts = await Promise.all(
        spends.map((event) => event.getTransactionReceipt()),
      );
      const paid = receipts.find(
        (receipt) => receipt.from === alice.wallet.address,
      );
      expect(paid?.status).toBe(1);
      const spend = spends.find(
        (event) => event.transactionHash === paid!.hash,
      )!;
      expect(await POOL.nullifierSpent(spend.topics[1])).toBe(true);
      expect(await POOL.nullifierSpent(spend.topics[2])).toBe(true);
      expect(await rpc.getBalance(alice.wallet.address)).toBeLessThan(
        gasWallet,
      );
    } finally {
      await restoreForkClock(snapshot);
    }
  } finally {
    await alice.context.close();
  }
});

test("a delayed memo reaches the recipient on refresh without a payment link", async ({
  browser,
}) => {
  const alice = await person(browser);
  try {
    const bob = await person(browser);
    try {
      await walletDeposit(alice.page, "ETH", "1", "idle");
      await refreshUntil(alice.page, /ETH/);
      const address = await receiveAddress(bob.page);
      // Model a recipient reading a mined transfer before publication. Only
      // the first GET is hidden. The sender and all later reads use the relayer.
      const missed = new Set<string>();
      const received = new Set<string>();
      const prefix = environment.relayerUrl.replace(/\/$/, "") + "/memos/";
      await bob.page.route(prefix + "0x*", (route) => {
        const request = route.request();
        if (request.method() !== "GET" || missed.has(request.url()))
          return route.continue();
        missed.add(request.url());
        return route.fulfill({
          status: 404,
          headers: { "access-control-allow-origin": "*" },
        });
      });
      bob.page.on("response", (response) => {
        if (
          response.request().method() === "GET" &&
          response.status() === 200 &&
          missed.has(response.url())
        )
          received.add(response.url());
      });

      const block = await rpc.getBlockNumber();
      await send(alice.page, "ETH", "0.25", address);
      await confirmAndFinish(
        alice.page,
        /^Review (direct|reclaimable) payment$/,
        /^Confirm (transfer|payment)$/,
        /Payment sent|Transfer sent/,
      );
      const transfers = await POOL.queryFilter(
        POOL.filters.Transact(),
        block + 1,
      );
      expect(transfers).toHaveLength(1);
      const payment = POOL.interface.parseLog(transfers[0])!;
      const url = prefix + payment.args.memoHash.toLowerCase();

      await nav(bob.page, "Overview");
      await expect(async () => {
        if (!received.has(url))
          await bob.page
            .getByRole("button", { name: "Refresh balances", exact: true })
            .click();
        expect(received.has(url)).toBe(true);
      }).toPass({ intervals: [1000, 2000, 5000], timeout: 120_000 });
      await nav(bob.page, /^(Shielded transfers|Transfers)$/);
      await expect(
        bob.page.getByRole("region", { name: "Collect your payments" }),
      ).toContainText("1 received payment", { timeout: 60_000 });
      expect(alice.problems).toEqual([]);
      expect(bob.problems).toEqual([]);
    } finally {
      await bob.context.close();
    }
  } finally {
    await alice.context.close();
  }
});
