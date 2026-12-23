import { expect, test } from "@playwright/test";
import { Contract, parseUnits } from "ethers";
import { DEPOSIT_ADAPTER } from "@seal-pool/sdk/stark";
import { createAccount } from "../e2e/fixtures/account-setup";
import { chainWallet } from "./fixtures/chain-wallet";
import {
  closeReceipt,
  dock,
  openDeposit,
  openFundedAccount,
  overviewBalance,
} from "./fixtures/app";
import {
  config,
  environment,
  fundedWallet,
  rpc,
  token,
} from "./fixtures/environment";

function depositAdapter() {
  const address = config.sealPool.depositAdapter;
  if (!address) throw new Error("Missing deposit adapter on the fork");
  return new Contract(address, DEPOSIT_ADAPTER, rpc);
}

test("the global switch keeps MetaMask connected for a sponsored Shield deposit", async ({
  page,
  context,
}) => {
  const wallet = await fundedWallet({ USDC: "31000" });
  const injected = await chainWallet(context, wallet, "MetaMask", 31339);
  await page.goto("/");
  await createAccount(page);
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  await nav
    .getByRole("button", { name: /^(Shielded transfers|Transfers)$/ })
    .click();
  const switchNetwork = page.locator(".wallet-network-switch");
  await expect(switchNetwork).toHaveAccessibleName(
    `Switch to localhost:${new URL(environment.rpcUrl).port}`,
  );
  await switchNetwork.click();
  await expect(switchNetwork).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: new RegExp(`MetaMask · ${wallet.address.slice(0, 6)}`),
    }),
  ).toBeVisible();
  await nav.getByRole("button", { name: "Shield", exact: true }).click();
  const card = page.locator(".shield-card");
  await expect(card.locator(".shield-balance")).toHaveText(
    /^Wallet: (?:\$31,000\.00|31,000 USDC)$/,
  );
  await card.getByRole("textbox", { name: "Amount" }).fill("30000");
  await card.getByRole("button", { name: "Shield", exact: true }).click();
  const review = page
    .locator("aside.shield-dock")
    .getByRole("dialog", { name: "Review shielding" });
  await expect(review).toContainText("MetaMask");
  await review.getByRole("button", { name: "Sign and shield" }).click();
  await expect(page.locator("aside.shield-dock")).toContainText(
    "Shielding complete",
    { timeout: 90_000 },
  );
  expect(injected.requests).toContain("wallet_switchEthereumChain");
  expect(injected.typedData.length).toBeGreaterThan(0);
  expect(injected.sent).toEqual([]);
});

test("the funded local wallet deposits ETH and sponsors USDC with MetaMask on another chain", async ({
  page,
  context,
}) => {
  const injected = await chainWallet(
    context,
    await fundedWallet(),
    "MetaMask",
    1,
  );
  await page.goto("/");
  await createAccount(page);
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  const panel = await openDeposit(page, "ETH");
  await expect(panel).toContainText(
    "Your funding wallet is on a different network.",
  );
  await expect(
    panel.getByRole("radio", { name: /ZK Intent Service/ }),
  ).toBeDisabled();
  await expect(panel).toContainText(
    "Use Wallet for ETH, or select USDC for a sponsored deposit.",
  );
  await panel
    .getByRole("button", { name: "Use funded local test wallet" })
    .click();
  await expect(panel.locator(".available-line strong")).not.toHaveText("—");
  await panel.getByRole("textbox", { name: "Amount to shield" }).fill("1");
  await panel.getByRole("button", { name: "Review shielding" }).click();
  const review = dock(page).getByRole("dialog", { name: "Review shielding" });
  await expect(review).toContainText("Local test wallet");
  await review.getByRole("button", { name: "Confirm shielding" }).click();
  await expect(dock(page)).toContainText("Shielding complete");
  await closeReceipt(page);
  await expect(await overviewBalance(page, "ETH")).toContainText("ETH");

  const owner = config.accounts[0];
  const before = await rpc.getTransactionCount(owner);
  const initialBlock = await rpc.getBlockNumber();
  const usdcPanel = await openDeposit(page, "USDC");
  const sponsorship = usdcPanel.getByRole("radio", {
    name: /ZK Intent Service/,
  });
  await expect(sponsorship).toBeEnabled();
  if (!(await sponsorship.isChecked())) await sponsorship.check();
  await usdcPanel
    .getByRole("textbox", { name: "Amount to shield" })
    .fill("100");
  await usdcPanel.getByRole("button", { name: "Review shielding" }).click();
  await expect(review).toContainText("Local test wallet");
  await expect(review).toContainText("Intent service fee");
  await review.getByRole("button", { name: "Sign and shield" }).click();
  await expect(dock(page)).toContainText("Shielding complete");
  const adapter = depositAdapter();
  const deposits = await adapter.queryFilter(
    adapter.filters.SponsoredDeposit(owner),
    initialBlock,
  );
  expect(deposits).toHaveLength(1);
  expect(DEPOSIT_ADAPTER.parseLog(deposits[0])?.args.amount).toBe(
    parseUnits("100", 6),
  );
  expect(await rpc.getTransactionCount(owner)).toBe(before);
  expect(injected.requests).not.toContain("wallet_switchEthereumChain");
  expect(injected.sent).toEqual([]);
  await closeReceipt(page);
  await expect(await overviewBalance(page, "USDC")).toContainText("USDC");
});

test("the hash-based relayer sponsors a USDC deposit from a zero-ETH wallet", async ({
  page,
  context,
}) => {
  const { wallet, chain, problems } = await openFundedAccount(page, context, {
    tokens: { USDC: "1000" },
  });
  const initialBlock = await rpc.getBlockNumber();
  const usdc = token("USDC");
  const amount = parseUnits("100", 6);
  const adapter = depositAdapter();
  expect(await rpc.getBalance(wallet.address)).toBe(0n);

  const panel = await openDeposit(page, "USDC");
  await expect(panel.getByText("Earns yield on Aave")).toBeVisible();
  const relayer = panel.getByRole("radio", { name: /ZK Intent Service/ });
  await expect(relayer).toBeEnabled();
  if (!(await relayer.isChecked())) await relayer.check();
  await panel.getByRole("textbox", { name: "Amount to shield" }).fill("100");
  const quoted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/relay/deposits/quote") &&
      response.status() === 200,
  );
  await panel.getByRole("button", { name: "Review shielding" }).click();
  const { maxFee, networkCost } = await (await quoted).json();
  const review = dock(page).getByRole("dialog", { name: "Review shielding" });
  await expect(review).toContainText("Intent service fee");
  await expect(review).toContainText("Private account · Aave");
  await review.getByRole("button", { name: "Sign and shield" }).click();
  await expect(dock(page)).toContainText("Shielding complete", {
    timeout: 90_000,
  });

  const [event] = await adapter.queryFilter(
    adapter.filters.SponsoredDeposit(wallet.address),
    initialBlock,
  );
  expect(event).toBeDefined();
  const decoded = DEPOSIT_ADAPTER.parseLog(event)!;
  expect(decoded.args.amount).toBe(amount);
  expect(decoded.args.fee).toBeGreaterThan(0n);
  expect(decoded.args.fee).toBeLessThan(amount);
  const receipt = await event.getTransactionReceipt();
  expect(receipt?.from.toLowerCase()).toBe(decoded.args.executor.toLowerCase());
  expect(receipt?.from.toLowerCase()).not.toBe(wallet.address.toLowerCase());
  expect(chain.typedData.map((data) => data.primaryType).sort()).toEqual([
    "DepositRequest",
    "Permit",
  ]);
  const signed = chain.typedData.find(
    (data) => data.primaryType === "DepositRequest",
  ).message;
  expect(BigInt(signed.maxFee)).toBe(BigInt(maxFee));
  expect(BigInt(networkCost.feeTokenAmount)).toBeGreaterThan(0n);
  expect(BigInt(networkCost.feeTokenAmount)).toBeLessThanOrEqual(
    BigInt(maxFee),
  );
  expect(decoded.args.fee).toBeLessThanOrEqual(BigInt(maxFee));
  const paid = (blockTag: number) =>
    usdc.balanceOf(decoded.args.executor, { blockTag });
  expect(
    (await paid(receipt.blockNumber)) - (await paid(receipt.blockNumber - 1)),
  ).toBe(decoded.args.fee);
  console.log(
    `Sponsored USDC deposit in ${receipt.hash}, ${receipt.gasUsed} gas. Quoted ${networkCost.feeTokenAmount}, maximum ${maxFee}, paid ${decoded.args.fee} base units.`,
  );
  expect(chain.sent).toEqual([]);
  expect(await rpc.getBalance(wallet.address)).toBe(0n);
  expect(await usdc.balanceOf(wallet.address)).toBe(parseUnits("900", 6));
  await closeReceipt(page);
  await expect(await overviewBalance(page, "USDC")).toContainText("USDC");
  expect(problems).toEqual([]);
});

test("Shield offers wallet confirmation when the relayer declines deposit sponsorship", async ({
  page,
  context,
}) => {
  const { wallet, chain } = await openFundedAccount(page, context, {
    tokens: { USDC: "1000" },
    eth: "1",
  });
  await page.route("**/relay/deposits/quote", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 422,
          headers: {
            "access-control-allow-origin": new URL(page.url()).origin,
          },
          json: { error: "unsupported_position" },
        })
      : route.continue(),
  );
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Shield", exact: true })
    .click();
  const card = page.locator(".shield-card");
  await expect(card).toContainText(/Wallet: (?:\$1,000\.00|1,000 USDC)/);
  await card.getByRole("textbox", { name: "Amount", exact: true }).fill("100");
  const quote = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/relay/deposits/quote" &&
      response.request().method() === "POST",
  );
  await card.getByRole("button", { name: "Shield", exact: true }).click();
  expect((await quote).status()).toBe(422);
  const panel = page.locator("aside.shield-dock");
  const review = panel.getByRole("dialog", { name: "Review shielding" });
  await expect(review).toContainText("Private account · Aave", {
    timeout: 90_000,
  });
  await expect(review).toContainText("Estimated by your wallet");
  expect(chain.typedData).toHaveLength(0);
  expect(chain.sent).toHaveLength(0);
  await review.getByRole("button", { name: "Confirm shielding" }).click();
  await expect(panel).toContainText("Shielding complete", { timeout: 90_000 });
  expect(await token("USDC").balanceOf(wallet.address)).toBe(
    parseUnits("900", 6),
  );
});

test("WETH without an allowance explains why the relayer cannot sponsor it", async ({
  page,
  context,
}) => {
  await openFundedAccount(page, context, { tokens: { WETH: "1" }, eth: "1" });
  const panel = await openDeposit(page, "WETH");
  await expect(panel).toContainText("Permit not possible with WETH");
  await expect(
    panel.getByRole("radio", { name: /ZK Intent Service/ }),
  ).toBeDisabled();
  await expect(panel.getByRole("radio", { name: /^Wallet/ })).toBeChecked();
});

for (const asset of ["ETH", "USDC"] as const) {
  test(`My deposit address shows ${asset} quickly and sweeps it into the private balance`, async ({
    page,
  }) => {
    const { environment, eventually, fundedWallet } = await import(
      "./fixtures/environment"
    );
    await page.goto("/");
    await createAccount(page);
    const sender = (await fundedWallet({ USDC: "200" }, "3")).connect(rpc);
    let panel;
    if (asset === "ETH") {
      await page
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("button", { name: "Shield", exact: true })
        .click();
      panel = page.locator(".shield-card");
      await panel.getByRole("button", { name: "Shield asset" }).click();
      await page.getByRole("option", { name: /^ETH\b/ }).click();
    } else {
      panel = await openDeposit(page, asset);
    }
    const openedAt = performance.now();
    await panel.getByRole("button", { name: "My deposit address" }).click();
    const exchange = panel.getByRole("region", { name: "Deposit address" });
    const state = (name: string) =>
      exchange.locator(`.exchange-deposit-sweep[data-state="${name}"]`);
    const addressText = exchange.locator("code.exchange-deposit-code");
    await expect(addressText).toHaveText(/^0x[\da-fA-F]{40}$/, {
      timeout: 5_000,
    });
    console.log(
      `${asset} deposit address shown in ${Math.round(performance.now() - openedAt)} ms`,
    );
    const address = (await addressText.innerText()).trim();
    const base = `${environment.relayerUrl}/relay/deposit-addresses/${address}`;
    const sweepStatus = () => fetch(base).then((r) => r.json());
    await eventually(
      "relayer registration",
      sweepStatus,
      (status) => status.state === "watching",
      45,
    );
    await expect(state("watching")).toContainText("Waiting for transfer");
    await expect(
      state("watching").locator("li[data-state=waiting]"),
    ).toHaveCount(3);
    await expect(state("watching").locator(".review-step-spin")).toHaveCount(0);
    await expect(state("watching").locator("li").first()).toContainText(
      "Waiting for transfer",
    );
    await expect(
      exchange.getByRole("button", { name: "Copy address" }),
    ).toBeVisible();
    await expect(exchange).toContainText(`chain ID ${config.chainId}`);
    const costs = exchange.locator(".exchange-deposit-costs");
    await expect(costs).toContainText("Ethereum mainnet gas");
    await expect(
      exchange.locator(".exchange-deposit-address > :last-child"),
    ).toHaveClass(/exchange-deposit-costs/);
    const recovery = exchange.getByLabel("Recover a stuck deposit", {
      exact: true,
    });
    await recovery.click();
    await expect(
      exchange.getByRole("button", { name: "Review recovery" }),
    ).toBeVisible();
    await recovery.click();
    await expect(
      exchange.getByRole("button", { name: "Review recovery" }),
    ).toHaveCount(0);
    await expect(
      costs.locator("dd").filter({ hasText: /0\.\d*[1-9]\d* ETH/ }),
    ).toHaveCount(2, {
      timeout: 20_000,
    });
    // Record browser timestamps so a fast status update cannot skip or shorten detection.
    await exchange.evaluate((element) => {
      const timeline: { step: number; label: string; at: number }[] = [];
      new MutationObserver(() => {
        const items = Array.from(
          element.querySelector(".review-steps")?.children ?? [],
        );
        const step = items.findIndex((item) =>
          item.querySelector(".review-step-spin"),
        );
        if (step < 0 || timeline.at(-1)?.step === step) return;
        timeline.push({
          step,
          label: items[step].querySelector("strong")?.textContent ?? "",
          at: performance.now(),
        });
        element.setAttribute(
          "data-progress-timeline",
          JSON.stringify(timeline),
        );
      }).observe(element, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["data-state"],
      });
    });
    const amount = parseUnits(
      asset === "ETH" ? "1" : "100",
      asset === "ETH" ? 18 : 6,
    );
    const send =
      asset === "ETH"
        ? await sender.sendTransaction({
            to: address,
            value: amount,
            gasLimit: 21_000n,
          })
        : await new Contract(
            await token("USDC").getAddress(),
            ["function transfer(address,uint256) returns(bool)"],
            sender,
          ).transfer(address, amount);
    expect((await send.wait())?.status).toBe(1);
    await expect(state("received").or(state("sweeping"))).toContainText(
      `Received ${asset === "ETH" ? "1 ETH" : "100 USDC"}`,
      { timeout: 35_000 },
    );
    const swept = await eventually(
      "the relayer sweep",
      sweepStatus,
      (state) => state.state === "swept",
      145,
    );
    expect(swept.sweptBy).toBe("relayer");
    expect(BigInt(swept.amount)).toBe(amount);
    expect(BigInt(swept.fee)).toBeLessThan(amount);
    const receipt = await rpc.getTransactionReceipt(swept.transactionHash);
    expect(receipt?.status).toBe(1);
    const factory = config.sealPool.depositAddressFactory;
    if (!factory)
      throw new Error("Missing deposit address factory on the fork");
    expect(receipt?.to?.toLowerCase()).toBe(factory.toLowerCase());
    await expect(state("swept")).toContainText("credited", {
      timeout: 35_000,
    });
    await expect(state("swept")).toContainText("relay fee");
    await expect(state("swept").locator("li[data-state=done]")).toHaveCount(3);
    const timeline = JSON.parse(
      (await exchange.getAttribute("data-progress-timeline")) ?? "[]",
    ) as { step: number; label: string; at: number }[];
    expect(timeline.map(({ step, label }) => ({ step, label }))).toEqual([
      { step: 0, label: expect.stringContaining("Transfer Detected") },
      { step: 1, label: expect.stringContaining("Relayer sweep") },
      { step: 2, label: expect.stringContaining("Waiting for confirmation") },
    ]);
    expect(timeline[1].at - timeline[0].at).toBeGreaterThanOrEqual(1000);
    await expect(addressText).toHaveText(address);
    await expect(
      exchange.getByRole("button", { name: "Copy address" }),
    ).toHaveCount(0);
    await panel.getByRole("button", { name: "Connected wallet" }).click();
    await panel.getByRole("button", { name: "My deposit address" }).click();
    await expect(state("swept")).toContainText("Sweep confirmed");
    await expect(addressText).toHaveText(address);
    await exchange
      .getByRole("button", { name: "New deposit", exact: true })
      .click();
    await expect(state("watching")).toContainText("Waiting for transfer");
    await expect(
      exchange.getByRole("button", { name: "Copy address" }),
    ).toBeVisible();
    if (asset === "ETH") {
      await expect(addressText).not.toHaveText(address);
      await expect(
        state("swept").locator(".review-steps li strong"),
      ).toContainText("Previous deposit");
      await expect(panel.locator(".shield-note")).toHaveText(
        "The sending address, asset and amount are public onchain. Your SEAL balance stays private.",
      );
    } else {
      await expect(addressText).toHaveText(address);
      await panel.getByRole("button", { name: "Connected wallet" }).click();
      await panel.getByRole("button", { name: "My deposit address" }).click();
      await expect(state("watching")).toContainText("Waiting for transfer");
      await expect(addressText).toHaveText(address);
    }
    await expect(await overviewBalance(page, asset)).toContainText(asset);
  });
}

test("Shield shows balances in the asset list and below the selected asset", async ({
  page,
  context,
}) => {
  await openFundedAccount(page, context, { tokens: { USDC: "123" }, eth: "2" });
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  await nav.getByRole("button", { name: "Shield", exact: true }).click();
  const amount = page.locator(".shield-amount");
  const selected = amount.locator(".shield-balance");
  const asset = amount.getByRole("button", { name: "Shield asset" });
  await expect(selected).toHaveText(/^Wallet: (?:\$123\.00|123 USDC)$/);
  await asset.click();
  const list = page.getByRole("listbox", { name: "Shield asset" });
  const entry = (symbol: string) =>
    list.getByRole("option", { name: new RegExp(`^${symbol}\\b`) });
  await expect(entry("USDC")).toContainText("123 USDC");
  // A deposit picker lists an amount only for a token the wallet holds.
  await expect(entry("WETH").locator(".token-select-balance")).toHaveCount(0);
  await expect(entry("ETH")).toContainText("2 ETH");
  await entry("ETH").click();
  await expect(selected).toHaveText("Wallet: 2 ETH");
  await expect(amount.getByRole("button", { name: "MAX" })).toHaveCount(0);
  await page.getByRole("tab", { name: "Unshield" }).click();
  await asset.click();
  // The shielded side reads as money, like the wallet's.
  await expect(entry("USDC")).toContainText(/Available ?(?:\$0\.00|0 USDC)/);
  await entry("USDC").click();
  await expect(selected).toContainText(/Shielded: (?:\$0\.00|0 USDC)/);
});

test("the top-bar Shield button opens and highlights the Shield form from other pages", async ({
  page,
  context,
}) => {
  const injected = await chainWallet(
    context,
    await fundedWallet(),
    "MetaMask",
    1,
  );
  await page.goto("/");
  await createAccount(page);
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  const topDeposit = page.locator(".topnav-deposit");
  const card = page.locator(".shield-card");
  const shieldDock = page.locator("aside.shield-dock");
  async function showDeposit() {
    // Observe the short pulse during the click. A busy browser can finish the
    // animation before Playwright returns from the tab assertion.
    const before = await page.evaluate(() => performance.now());
    await Promise.all([
      page.waitForFunction(
        (start) =>
          document
            .querySelector(".shield-account")
            ?.getAnimations()
            .some(
              (animation) =>
                animation.playState === "running" &&
                typeof animation.startTime === "number" &&
                animation.startTime >= start &&
                animation.effect instanceof KeyframeEffect &&
                animation.effect
                  .getKeyframes()
                  .some((key) => key.boxShadow !== undefined),
            ),
        before,
        { timeout: 30_000 },
      ),
      topDeposit.click(),
    ]);
    await expect(
      card.getByRole("tab", { name: "Shield", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(shieldDock.getByRole("dialog")).toHaveCount(0);
  }
  for (const name of ["Overview", "Swap", /^(Shielded transfers|Transfers)$/]) {
    await nav.getByRole("button", { name, exact: true }).click();
    await showDeposit();
  }
  const amount = card.getByRole("textbox", { name: "Amount" });
  await amount.fill("100");
  await expect(card).toContainText(
    "Your funding wallet is on a different network.",
  );

  await card.getByRole("tab", { name: "Unshield" }).click();
  await showDeposit();
  await expect(amount).toHaveValue("100");

  const owner = config.accounts[0];
  const nonce = await rpc.getTransactionCount(owner);
  const block = await rpc.getBlockNumber();
  await card
    .getByRole("button", { name: "Use funded local test wallet" })
    .click();
  const localWallet = page.getByRole("button", {
    name: /Local test wallet · 0x/,
  });
  await expect(localWallet).toBeVisible();
  await expect(card.locator(".shield-balance")).toHaveText(
    /Wallet: (?:\$[\d,.]+|[\d,.]+ USDC)/,
  );
  await card.getByRole("button", { name: "Shield", exact: true }).click();
  const review = shieldDock.getByRole("dialog", { name: "Review shielding" });
  await expect(review).toContainText("Intent service fee");
  await review.getByRole("button", { name: "Sign and shield" }).click();
  await expect(shieldDock).toContainText("Shielding complete", {
    timeout: 90_000,
  });
  const adapter = depositAdapter();
  const [deposit] = await adapter.queryFilter(
    adapter.filters.SponsoredDeposit(owner),
    block,
  );
  expect(DEPOSIT_ADAPTER.parseLog(deposit)?.args.amount).toBe(
    parseUnits("100", 6),
  );
  expect(await rpc.getTransactionCount(owner)).toBe(nonce);
  expect(injected.requests).not.toContain("wallet_switchEthereumChain");
  expect(injected.sent).toEqual([]);

  await page.reload();
  await expect(localWallet).toBeVisible();
  await nav.getByRole("button", { name: "Activity", exact: true }).click();
  const entry = page
    .locator("button.activity-row")
    .filter({ hasText: /Deposit.*100 USDC/ });
  await expect(entry).toHaveAttribute("aria-expanded", "false");
  await entry.click();
  const details = page.getByRole("region", { name: "Deposit", exact: true });
  // The detail opens on its status and time, then the amount.
  await expect(details.locator("time")).toBeVisible();
  await expect(details.locator("dd").last()).toContainText("100 USDC");
  await expect(entry.locator(".activity-chevron svg")).toHaveCSS(
    "transform",
    "matrix(0, 1, -1, 0, 0, 0)",
  );
  await entry.press("Enter");
  await expect(entry).toHaveAttribute("aria-expanded", "false");
  await expect(details).toHaveCount(0);
  await expect(entry).toBeFocused();
});
