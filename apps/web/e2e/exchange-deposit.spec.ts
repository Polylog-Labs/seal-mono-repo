import { expect, test, type Page } from "./fixtures/test";
import { Interface, toBeHex } from "ethers";
import { DEPOSIT_ADDRESS_FACTORY_ABI, depositAddressOf } from "@seal-pool/sdk";
import mock from "../test-support/fork-deployment.ts";
import {
  accountDock,
  openAssetAction,
  saveLockedAccount,
  setupCode,
  unlockAccount,
} from "./fixtures/account-setup";
import { fundedSealPool } from "./fixtures/funded-pool";
import {
  installPool,
  layerPoolRpc,
  rpcUrl,
  servePool,
  type PoolConfig,
  type RpcRequest,
} from "./fixtures/seal-pool";
import { testXWingKey } from "../test-support/xwing-key";

/**
 * My deposit address, from the deposit page (Shield) and the Deposit panel: beside the wallet
 * deposit, the account's own deposit address for the asset, or why this deployment can't give one.
 */

/** `FIXTURE_PASSWORD` of fixtures/account-access.ts, which runs in the page. */
const FIXTURE_PASSWORD = "fixture passphrase with seven plain words";

const RELAYER = "https://intent.sealpool.app";
const KEY = testXWingKey("49");
/** The mock pool with a production-style relayer: a pinned key, no discovery. */
const relayed = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: KEY,
} as unknown as PoolConfig;

/**
 * A relayer that sweeps this deployment's deposit addresses (`sweeps`), or doesn't. It computes
 * each registered address from its terms, as the real one does, and records what it was sent.
 */
async function depositRelayer(page: Page, sweeps = true) {
  const factory = mock.walletDeployment.depositAddresses;
  const registered: { address: string; body: any }[] = [];
  await page.route(`${RELAYER}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/relay/info")
      return route.fulfill({
        json: {
          transport: "private-queue",
          mode: "test-subsidy",
          chainId: String(mock.chainId),
          pool: mock.pool,
          submissionKey: KEY,
          operations: ["transfer", "withdraw"],
          depositAddresses: sweeps
            ? { factory, expireDays: 30, pollSeconds: 30 }
            : null,
        },
      });
    const watched = (address: string) => ({
      address,
      state: "watching",
      expiresAt: Math.floor(Date.now() / 1000) + 30 * 86_400,
      sweeps: 0,
    });
    if (path.startsWith("/relay/deposit-addresses/")) {
      const address = path.split("/").pop()!.toLowerCase();
      const known = registered.find((r) => r.address.toLowerCase() === address);
      return known
        ? route.fulfill({ json: watched(known.address) })
        : route.fulfill({
            status: 404,
            json: { error: "Not watched", reason: "not_registered" },
          });
    }
    if (path === "/relay/deposit-addresses" && request.method() === "POST") {
      const body = request.postDataJSON();
      const address = depositAddressOf({
        factory,
        terms: {
          ...body.terms,
          maxFee: BigInt(body.terms.maxFee),
        },
      });
      registered.push({ address, body });
      return route.fulfill({ json: watched(address) });
    }
    return route.fulfill({ status: 404, json: { error: "Not found" } });
  });
  return registered;
}

/**
 * Answers the deposit-address factory as the contract would: `quote` recomputes the address. An
 * address added to the returned `funded` holds 1 USDC from then on.
 */
function depositAddressFactory(
  factory = mock.walletDeployment.depositAddresses,
  fundFirst = false,
) {
  const abi = new Interface(DEPOSIT_ADDRESS_FACTORY_ABI);
  const quoted = Object.assign([] as string[], { funded: new Set<string>() });
  function answer(q: RpcRequest) {
    const call = q.method === "eth_call" ? q.params[0] : undefined;
    if (call?.to?.toLowerCase() !== factory.toLowerCase()) return;
    const [terms] = abi.decodeFunctionData("quote", call.data);
    if (terms.position >> 160n)
      return {
        jsonrpc: "2.0",
        id: q.id,
        error: {
          code: 3,
          message: "execution reverted",
          data: abi.encodeErrorResult("IdlePositionRequired", [terms.position]),
        },
      };
    const account = depositAddressOf({
      factory,
      terms: {
        position: toBeHex(terms.position, 32),
        precommitment: terms.precommitment,
        hint: terms.hint,
        maxFee: terms.maxFee,
        maxFeeBps: Number(terms.maxFeeBps),
        rescuer: terms.rescuer,
      },
    });
    if (fundFirst && !quoted.length) quoted.funded.add(account);
    quoted.push(account);
    return {
      jsonrpc: "2.0",
      id: q.id,
      result: abi.encodeFunctionResult("quote", [
        account,
        quoted.funded.has(account) ? 1_000_000n : 0n,
        0n,
      ]),
    };
  }
  return { answer, quoted };
}

/** An unlocked account holding 25 USDC, with the factory answering. Returns its quoted addresses. */
async function openFundedAccount(
  page: Page,
  deployment: PoolConfig = mock,
  recoveryChecked = true,
) {
  const usdc = mock.walletDeployment.positions.find(
    (p) => p.symbol === "USDC" && p.mode === "idle",
  )!;
  await page.route("**/api/market?kind=prices", (route) =>
    route.fulfill({
      json: { quotes: { USDC: { usd: 1, updatedAt: Date.now() } } },
    }),
  );
  const { answer, quoted } = depositAddressFactory();
  await installPool(page, deployment, undefined, (q) =>
    q.method === "eth_getCode" ? "0x" : undefined,
  );
  layerPoolRpc(page, answer);
  const commitment = await page.evaluate(
    async ({ config, position, recoveryChecked }) => {
      const path = "/e2e/fixtures/funded-account.ts";
      const { fundedAccountFixture } = await import(/* @vite-ignore */ path);
      return fundedAccountFixture(
        config,
        position,
        "25000000",
        recoveryChecked,
      );
    },
    { config: { ...mock, rpcUrl }, position: usdc.id, recoveryChecked },
  );
  await fundedSealPool(page, mock, BigInt(commitment));
  await page.reload();
  await unlockAccount(page, FIXTURE_PASSWORD);
  return quoted;
}

const openShield = (page: Page) =>
  page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Shield", exact: true })
    .click();

/** A first visit opens account setup. A locked account can open Shield. */
async function openLockedShield(page: Page, deployment: PoolConfig) {
  await servePool(page, deployment);
  await saveLockedAccount(page, deployment);
  await page.goto("/");
  await openShield(page);
}

test("Ethereum Aave positions direct the user to a wallet deposit", async ({
  page,
}) => {
  await page.route(rpcUrl, (route) => {
    const q = route.request().postDataJSON();
    return route.fulfill({
      json: {
        jsonrpc: "2.0",
        id: q.id,
        result: q.method === "eth_chainId" ? "0x1" : "0x0",
      },
    });
  });
  await page.goto("/e2e/fixtures/exchange-deposit-network.html?existing");
  await expect(
    page.getByText(/Deposit addresses require idle custody/),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy address" })).toHaveCount(
    0,
  );
});

test("the Shield page's deposit offers a deposit from an exchange beside the wallet", async ({
  page,
}) => {
  await openLockedShield(page, mock);
  const card = page.locator(".shield-card");
  const from = card.getByRole("group", { name: "How to shield" });
  await expect(from.getByRole("button")).toHaveText([
    "Connected wallet",
    "My deposit address",
  ]);
  await expect(
    from.getByRole("button", { name: "Connected wallet" }),
  ).toHaveAttribute("aria-pressed", "true");
  await from.getByRole("button", { name: "My deposit address" }).click();
  // Deriving an address needs the unlocked account's recovery words.
  const exchange = card.getByRole("region", {
    name: "Deposit address",
  });
  await expect(exchange).toContainText(
    "Open your account to get a deposit address.",
  );
  await expect(
    card.getByRole("button", { name: "Shield", exact: true }),
  ).toHaveCount(0);
  await exchange.getByRole("button", { name: "Open account" }).click();
  await expect(page.locator(".modal.account-dock")).toBeVisible();
});

test("an open account's exchange deposit shows its address on the Shield page, on a desktop and a phone", async ({
  page,
}) => {
  const registered = await depositRelayer(page);
  const quoted = await openFundedAccount(page, relayed);
  await openShield(page);
  const card = page.locator(".shield-card");
  await card
    .getByRole("group", { name: "How to shield" })
    .getByRole("button", { name: "My deposit address" })
    .click();
  const exchange = card.getByRole("region", {
    name: "Deposit address",
  });
  // The address the factory itself computes for these terms, with its QR code and the rules.
  const address = exchange.locator(".exchange-deposit-code");
  await expect(address).toHaveText(/^0x[0-9a-fA-F]{40}$/);
  expect(quoted).toContain(await address.textContent());
  await expect(
    exchange.getByRole("img", { name: "QR code of the deposit address" }),
  ).toBeVisible();
  await expect(exchange).toContainText(
    "Send test USDC on Sepolia to this address",
  );
  await expect(card).toContainText(
    "from an exchange or another wallet to your own deposit address.",
  );
  // The relayer is told of the address and the progress shows that it is waiting.
  await expect.poll(() => registered.length).toBe(1);
  await expect(exchange.locator(".exchange-deposit-sweep")).toContainText(
    "Waiting for transfer",
  );
  // Once found, the address is read again at the next poll, not over and over. The address shows
  // as soon as it is found; the opening scan still reads the rest of the gap and the other
  // positions' addresses, so wait for it to end first.
  await expect
    .poll(async () => {
      const before = quoted.length;
      await page.waitForTimeout(750);
      return quoted.length === before;
    })
    .toBe(true);
  const reads = quoted.length;
  await page.waitForTimeout(3_000);
  expect(quoted.length).toBe(reads);
  // It was sent the terms alone, and computed the very address shown from them.
  expect(registered.map((r) => r.address)).toEqual([
    await address.textContent(),
  ]);
  expect(registered[0].body.terms.position.toLowerCase()).toBe(
    mock.walletDeployment.positions
      .find((p) => p.symbol === "USDC" && p.mode === "idle")!
      .id.toLowerCase(),
  );
  expect(Object.keys(registered[0].body)).toEqual(["terms"]);
  expect(Object.keys(registered[0].body.terms).sort()).toEqual([
    "hint",
    "maxFee",
    "maxFeeBps",
    "position",
    "precommitment",
    "rescuer",
  ]);
  // A token without a fee schedule: the reason, not a missing option.
  await card.getByRole("button", { name: "Shield asset" }).click();
  await page.getByRole("option", { name: /WBTC/ }).click();
  await expect(card.getByRole("group", { name: "Deposit address" })).toHaveText(
    "Choose USDC, USDT, WETH or DAI for a new deposit address on this network.",
  );
  // On a phone the same choice, inside the screen.
  await page.setViewportSize({ width: 390, height: 844 });
  await card.getByRole("button", { name: "Shield asset" }).click();
  await page.getByRole("option", { name: /USDT/ }).click();
  await expect(address).toHaveText(/^0x[0-9a-fA-F]{40}$/);
  const box = (await exchange.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

/** Opens Shield's "My deposit address" and returns the deposit-address region. */
async function openAddress(page: Page) {
  await openShield(page);
  const card = page.locator(".shield-card");
  await card
    .getByRole("group", { name: "How to shield" })
    .getByRole("button", { name: "My deposit address" })
    .click();
  return card.getByRole("region", { name: "Deposit address" });
}

/** A reload asks for the password if the browser couldn't restore the in-memory unlock. */
async function reopenAddress(page: Page) {
  await page.reload();
  const exchange = await openAddress(page);
  await expect(exchange).toBeVisible();
  const open = exchange.getByRole("button", { name: "Open account" });
  if (await open.isVisible()) await unlockAccount(page, FIXTURE_PASSWORD, open);
  return exchange;
}

test("a previous factory's deposit stays recoverable while only the new address is registered", async ({
  page,
}) => {
  const previousDepositAddressFactory = `0x${"ee".repeat(20)}`;
  const registered = await depositRelayer(page);
  const current = await openFundedAccount(page, {
    ...relayed,
    sealPool: { ...relayed.sealPool, previousDepositAddressFactory },
  });
  const previous = depositAddressFactory(previousDepositAddressFactory, true);
  layerPoolRpc(page, previous.answer);
  const exchange = await openAddress(page);
  await expect.poll(() => registered.length).toBe(1);
  await expect.poll(() => previous.quoted.funded.size).toBe(1);
  const [original] = previous.quoted.funded;
  const [{ address }] = registered;
  expect(current).toContain(address);
  expect(address).not.toBe(original);
  await expect(exchange.locator(".exchange-deposit-code")).toHaveText(address);
  await exchange.locator(".deposit-rescue > summary").click();
  const waiting = exchange.locator(".exchange-deposit-pending");
  await expect(waiting).toContainText(original);
  await expect(waiting).toContainText("1 USDC");
  await expect(waiting).toContainText("wallet to sweep");
  await expect(
    waiting.getByRole("button", { name: "Ask the relayer to sweep it" }),
  ).toHaveCount(0);
  expect(registered).toHaveLength(1);
});

test("exchange deposits wait for recovery confirmation while existing funds remain recoverable", async ({
  page,
}) => {
  const registered = await depositRelayer(page);
  const quoted = await openFundedAccount(page, relayed, false);
  const exchange = await openAddress(page);
  await expect(exchange).toContainText(
    "Your deposit address will appear after you check your backup.",
  );
  await expect.poll(() => quoted.length).toBeGreaterThan(0);
  await expect(
    exchange.getByLabel("Recover a stuck deposit", { exact: true }),
  ).toBeVisible();
  await expect(exchange.locator(".exchange-deposit-code")).toHaveCount(0);
  await expect(exchange.getByRole("img")).toHaveCount(0);
  expect(registered).toHaveLength(0);

  await page
    .locator(".main-column > .recovery-notice")
    .getByRole("button", { name: "Save and check" })
    .click();
  const dock = accountDock(page);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    dock.getByRole("button", { name: "Save recovery file" }).click(),
  ]);
  await dock
    .getByLabel("Setup code", { exact: true })
    .fill(await setupCode((await download.path())!));
  expect(registered).toHaveLength(0);
  await dock.getByRole("button", { name: "Check recovery file" }).click();
  await dock.getByRole("button", { name: "Done", exact: true }).click();
  const address = exchange.locator(".exchange-deposit-code");
  await expect(address).toHaveText(/^0x[0-9a-fA-F]{40}$/);
  await expect.poll(() => registered.length).toBe(1);
  expect(registered[0].address).toBe(await address.textContent());
});

test("the address is the same at every opening, and shows before the chain is read again", async ({
  page,
}) => {
  await depositRelayer(page);
  const quoted = await openFundedAccount(page, relayed);
  const exchange = await openAddress(page);
  const address = exchange.locator(".exchange-deposit-code");
  await expect(address).toHaveText(/^0x[0-9a-fA-F]{40}$/);
  const first = (await address.textContent())!;
  // Every address through the gap was read once, to find funds sent to any of them.
  await expect.poll(() => new Set(quoted).size).toBeGreaterThanOrEqual(5);
  // One address for now: there is no other to ask for.
  await expect(
    exchange.getByRole("button", { name: "New address" }),
  ).toHaveCount(0);
  // What the browser keeps names no address: the record is encrypted with the account's key.
  const kept = await page.evaluate(() =>
    Object.entries(localStorage).filter(([key]) => key.includes("deposit")),
  );
  expect(kept).toHaveLength(1);
  expect(kept[0][0]).toMatch(/^seal:deposit-addresses:v1:seal:account:v1:/);
  expect(Object.keys(JSON.parse(kept[0][1])).sort()).toEqual(["data", "iv"]);
  expect(JSON.stringify(kept).toLowerCase()).not.toContain(
    first.slice(2).toLowerCase(),
  );

  // A new opening, with the factory not answering: the address shows at once, and it is the same.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  const factory = mock.walletDeployment.depositAddresses.toLowerCase();
  await page.route(rpcUrl, async (route) => {
    const body = route.request().postDataJSON();
    const requests = Array.isArray(body) ? body : [body];
    if (
      requests.some(
        (q) =>
          q.method === "eth_call" && q.params[0]?.to?.toLowerCase() === factory,
      )
    )
      await held;
    return route.fallback();
  });
  const reads = quoted.length;
  const again = await reopenAddress(page);
  await expect(again.locator(".exchange-deposit-code")).toHaveText(first);
  await expect(
    again.getByRole("img", { name: "QR code of the deposit address" }),
  ).toBeVisible();
  // Nothing was confirmed in this opening yet.
  expect(quoted.length).toBe(reads);
  release();
  await expect.poll(() => quoted.length).toBeGreaterThan(reads);
  await expect(again.locator(".exchange-deposit-code")).toHaveText(first);
});

test("funds at the address stay in progress through a relayer polling gap", async ({
  page,
}) => {
  await depositRelayer(page);
  const quoted = await openFundedAccount(page, relayed);
  const exchange = await openAddress(page);
  const address = exchange.locator(".exchange-deposit-code");
  await expect(address).toHaveText(/^0x[0-9a-fA-F]{40}$/);
  const first = (await address.textContent())!;
  await expect(exchange).toContainText("Waiting for transfer");
  // A deposit arrives. At the next opening the same address shows, with what waits at it.
  quoted.funded.add(first);
  const again = await reopenAddress(page);
  const progress = again.locator(".exchange-deposit-sweep");
  await expect(progress.getByRole("status")).toContainText("Relayer sweep");
  await expect(progress).toContainText("Received 1 USDC.");
  await expect(again.locator(".exchange-deposit-code")).toHaveText(first);

  // A sweep empties the address before the relayer's status changes from watching.
  quoted.funded.delete(first);
  const reads = () =>
    quoted.filter((quotedAddress) => quotedAddress === first).length;
  const fundedReads = reads();
  await expect.poll(reads).toBeGreaterThanOrEqual(fundedReads + 2);
  await expect(progress).toHaveAttribute("data-state", "received");
  await expect(progress.getByRole("status")).toContainText("Relayer sweep");
});

test("where the relayer doesn't sweep deposit addresses, the screen says to sweep from a wallet", async ({
  page,
}) => {
  const registered = await depositRelayer(page, false);
  await openFundedAccount(page, relayed);
  await openShield(page);
  const card = page.locator(".shield-card");
  await card
    .getByRole("group", { name: "How to shield" })
    .getByRole("button", { name: "My deposit address" })
    .click();
  const exchange = card.getByRole("region", {
    name: "Deposit address",
  });
  await expect(exchange.locator(".exchange-deposit-code")).toHaveText(
    /^0x[0-9a-fA-F]{40}$/,
  );
  await expect(exchange).toContainText("Automatic sweeping unavailable");
  await expect(exchange).toContainText(
    "You can sweep a received deposit from a wallet.",
  );
  // Nothing was registered: a relayer that doesn't sweep is never told of an address.
  expect(registered).toEqual([]);
});

test("the Deposit panel offers an address beside the wallet, and says why for a token it can't take", async ({
  page,
}) => {
  await page.setViewportSize({ width: 440, height: 956 });
  await openFundedAccount(page);
  await openAssetAction(page, "USDC", "Shield");
  const panel = page.getByRole("dialog", { name: "Shield", exact: true });
  const from = panel.getByRole("group", { name: "How to shield" });
  await expect(panel.getByLabel("Amount to shield")).toBeVisible();
  await from.getByRole("button", { name: "My deposit address" }).click();
  // The address takes the form's place: no amount, no wallet, no review.
  await expect(panel.getByLabel("Amount to shield")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /^Review/ })).toHaveCount(0);
  await expect(
    panel
      .getByRole("region", { name: "Deposit address" })
      .locator(".exchange-deposit-code"),
  ).toHaveText(/^0x[0-9a-fA-F]{40}$/);
  const copy = panel.getByRole("button", { name: "Copy address" });
  const recovery = panel.locator(".deposit-rescue > summary");
  for (const width of [440, 375]) {
    await page.setViewportSize({ width, height: 844 });
    const button = (await copy.boundingBox())!;
    const icon = (await recovery.boundingBox())!;
    expect(icon.y).toBeCloseTo(button.y, 0);
    expect(icon.height).toEqual(button.height);
    expect(icon.width).toBeGreaterThanOrEqual(44);
    expect(icon.x - button.x - button.width).toBeGreaterThanOrEqual(8);
    await recovery.click();
    await expect(panel.locator(".deposit-rescue fieldset")).toBeVisible();
    await recovery.click();
  }
  await panel.getByRole("button", { name: "Select asset" }).click();
  await page.getByRole("option", { name: /WBTC/ }).click();
  await expect(
    panel.getByRole("group", { name: "Deposit address" }),
  ).toContainText("Choose USDC, USDT, WETH or DAI");
  await from.getByRole("button", { name: "Connected wallet" }).click();
  await expect(panel.getByLabel("Amount to shield")).toBeVisible();
});

test("a deployment without a deposit-address contract says so on the Shield page", async ({
  page,
}) => {
  await openLockedShield(page, {
    ...mock,
    sealPool: { ...mock.sealPool!, depositAddressFactory: undefined },
  });
  const card = page.locator(".shield-card");
  await card
    .getByRole("group", { name: "How to shield" })
    .getByRole("button", { name: "My deposit address" })
    .click();
  await expect(card.getByRole("group", { name: "Deposit address" })).toHaveText(
    "Deposit addresses aren’t available on Ethereum Sepolia: this deployment has no deposit-address contract.",
  );
});
