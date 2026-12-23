/** Run with just full-e2e-test --margin margin.spec.ts. Real wallet, relayer,
 * Aave and Uniswap on an isolated Ethereum fork. Nothing is broadcast. */
import { expect, test } from "@playwright/test";
import { parseUnits } from "ethers";
import {
  closeReceipt,
  confirmAndFinish,
  openFundedAccount,
  walletDeposit,
} from "./fixtures/app";
import { config, token } from "./fixtures/environment";

test("review and pay for a margin trade and a SEAL loop in wallet USDC", async ({
  page,
  context,
}) => {
  test.skip(
    !config.sealPool.marginAdapters?.length,
    "Use the --margin app fork",
  );
  const { wallet, chain, problems } = await openFundedAccount(page, context, {
    tokens: { WETH: "3", USDC: "200" },
    eth: "10",
  });
  const nav = (name: string) =>
    page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("button", { name, exact: true })
      .click();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const usdc = token("USDC");
  const weth = token("WETH");
  const balance = (): Promise<bigint> => usdc.balanceOf(wallet.address);
  await walletDeposit(page, "ETH", "1", "idle");
  await nav("Settings");
  for (const name of ["Margin", "Looped yield"]) {
    const toggle = page.getByRole("switch", { name, exact: true });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
  }
  for (const name of ["Margin", "Looped yield"]) {
    const loop = name === "Looped yield";
    await nav(name);
    const ticket = page.locator(
      loop ? ".margin-columns .margin-ticket" : ".mt-page .margin-ticket",
    );
    await expect(ticket.locator("#margin-amount")).toBeVisible({
      timeout: 120000,
    });
    if (loop) await button("SEAL balance").click();
    await ticket.locator("#margin-amount").fill("0.25");
    await ticket.locator(":scope > .button").click({ timeout: 60000 });
    await expect(page.locator(".margin-dialog-content")).toContainText(
      "0.02%",
      { timeout: 90000 },
    );
    const before = await balance();
    const signed = chain.typedData.length;
    await button("Relayer · USDC").click();
    await button("Review USDC fee").click();
    const submit = page.getByRole("button", {
      name: /^Pay [\d.]+ USDC and open$/,
    });
    await expect(submit).toBeEnabled({ timeout: 180000 });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(
      chain.typedData
        .slice(signed)
        .some((d) => d.primaryType === "ReceiveWithAuthorization"),
    ).toBe(false);
    const fee = parseUnits((await submit.innerText()).split(" ")[1], 6);
    expect(fee).toBeGreaterThan(0n);
    await submit.click();
    await expect(
      page.getByText("Position opened", { exact: true }).first(),
    ).toBeVisible({ timeout: 120000 });
    expect(await balance()).toBe(before - fee);
    expect(chain.typedData.at(-1).primaryType).toBe("ReceiveWithAuthorization");
    await button("Done").click();
    const beforeClose = await weth.balanceOf(wallet.address);
    await button("Close position").click({ timeout: 90000 });
    const dialog = page.locator(".margin-dialog-content");
    await expect(dialog).toContainText(
      loop ? "idle SEAL balance" : "your wallet",
    );
    await button("Confirm close").click();
    await expect(
      page.getByText("Position closed", { exact: true }).first(),
    ).toBeVisible({ timeout: 120000 });
    if (loop) {
      await expect(button("Move to SEAL")).toHaveCount(0);
      await button("Done").click();
    } else {
      // A wallet close returns WETH first. Moving precisely those proceeds
      // to an idle note requires a separate deposit confirmation.
      const afterClose = await weth.balanceOf(wallet.address);
      expect(afterClose).toBeGreaterThan(beforeClose);
      await button("Move to SEAL").click();
      await confirmAndFinish(
        page,
        "Review shielding",
        "Confirm shielding",
        "Shielding complete",
        180_000,
      );
      await closeReceipt(page);
      expect(await weth.balanceOf(wallet.address)).toBe(beforeClose);
    }
    await expect(page.locator(".margin-position")).toHaveCount(0, {
      timeout: 90000,
    });
  }
  expect(problems).toEqual([]);
});
