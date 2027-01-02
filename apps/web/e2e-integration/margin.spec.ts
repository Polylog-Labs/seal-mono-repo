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

test("open, edit and close a wallet trade and a SEAL loop with live equity on Overview", async ({
  page,
  context,
}) => {
  test.skip(
    !config.sealPool.marginAdapters?.length,
    "Use the --margin app fork",
  );
  const { wallet, chain, problems } = await openFundedAccount(page, context, {
    tokens: { WETH: "3", USDC: "2000" },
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
    if (loop) await button("Relayer · USDC").click();
    await expect(button("Relayer · USDC")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await button("Review USDC fee").click();
    const submit = page.getByRole("button", {
      name: /^Pay [\d.]+ USDC and open$/,
    });
    await expect(submit).toBeEnabled({ timeout: 180000 });
    if (!loop) {
      await button("Cancel").click();
      await expect(ticket.locator("#margin-amount")).toHaveValue("0.25");
      await expect(page.locator(".position-request-dialog")).toHaveCount(0);
      expect(await balance()).toBe(before);
      await ticket.locator(":scope > .button").click({ timeout: 60000 });
      await button("Review USDC fee").click();
      await expect(submit).toBeEnabled({ timeout: 180000 });
    }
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
    const position = page.locator(".margin-position");
    await expect(position).toContainText(/P&L\s*[+−]?<?\$/, {
      timeout: 90_000,
    });
    const edits = loop
      ? ["Increase leverage", "Reduce leverage"]
      : [
          "Add collateral",
          "Repay debt",
          "Increase leverage",
          "Reduce leverage",
        ];
    for (const edit of edits) {
      await button("Manage").click({ timeout: 90_000 });
      await ticket.getByRole("button", { name: edit, exact: true }).click();
      if (edit === "Reduce leverage")
        await ticket.getByRole("button", { name: "25%", exact: true }).click();
      else
        await ticket
          .locator("#margin-amount")
          .fill(edit === "Repay debt" ? "5" : "0.02");
      await button("Review changes").click();
      await expect(ticket).toContainText("Confirm changes");
      await button("Confirm changes").click();
      await expect(ticket).toContainText("Position updated", {
        timeout: 120_000,
      });
      await button("Done").click();
      await expect(position).toHaveCount(1);
    }
    await nav("Overview");
    const overview = page.locator(".overview-margin-row");
    await expect(overview).toHaveCount(1, { timeout: 90_000 });
    await expect(overview.locator(".token-pair")).toBeVisible();
    await expect(overview).toContainText(/P&L\s*[+−]?<?\$/, {
      timeout: 90_000,
    });
    const split = page.locator(".balance-composition");
    await expect(split).toContainText("Margin equity");
    const [privateUsd, marginUsd] = (
      await split.locator("b").allTextContents()
    ).map((s) => Number(s.replace(/[$,]/g, "")));
    expect(marginUsd).toBeGreaterThan(0);
    await expect
      .poll(async () => {
        const value = await page
          .getByTestId("private-balance")
          .getAttribute("aria-label");
        return Math.abs(
          Number(value?.split("$").pop()?.replaceAll(",", "")) -
            privateUsd -
            marginUsd,
        );
      })
      .toBeLessThan(0.03);
    await button("Hide balance").click();
    await expect(overview).not.toContainText("$");
    await expect(split).toHaveCount(0);
    await button("Show balance").click();
    await button("View position").click();
    await expect(position).toBeFocused({ timeout: 90_000 });
    if (!loop) {
      // Max covers interest between review and execution. Repaying the debt
      // must leave the supplied assets visible and available to close.
      await button("Manage").click();
      await button("Repay debt").click();
      await ticket.getByRole("button", { name: "Max", exact: true }).click();
      await button("Review changes").click();
      await expect(ticket).toContainText("Any excess is returned to you.");
      await button("Confirm changes").click();
      await expect(ticket).toContainText("Position updated", {
        timeout: 90_000,
      });
      await button("Done").click();
      await expect(position).toContainText("∞", { timeout: 90_000 });
      await expect(position).toContainText(/P&L\s*[+−]?<?\$/, {
        timeout: 90_000,
      });
    }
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
