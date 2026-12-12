import { expect, test, type Page } from "./fixtures/test";
import { mkdir } from "node:fs/promises";

/** An AML report's contents: see fixtures/statement-view.tsx. */
const fixture = (view: "aml" | "verify") => `/e2e/fixtures/statement-view.html?view=${view}`;

/** Writes a screenshot when SEAL_STATEMENT_SHOTS names a directory. */
async function shot(page: Page, name: string) {
  const dir = process.env.SEAL_STATEMENT_SHOTS;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  const theme = (await page.evaluate(() => document.documentElement.dataset.theme)) === "blue" ? "dark" : "light";
  await page.screenshot({
    path: `${dir}/${name}-${page.viewportSize()?.width}-${theme}.png`,
    fullPage: true,
  });
}

/** Nothing inside `card` reaches past its edges, and the page doesn't scroll sideways. */
async function fits(page: Page, card: string) {
  const spill = await page.locator(card).evaluate((element) => {
    const box = element.getBoundingClientRect();
    const out: string[] = [];
    for (const child of element.querySelectorAll("*")) {
      const r = child.getBoundingClientRect();
      if (!r.width) continue;
      // Inside a scroller, only the scroller's own box counts.
      const clipped = child.parentElement?.closest(".statement-scroll");
      if (clipped && clipped !== child && element.contains(clipped)) continue;
      if (r.left < box.left - 0.5 || r.right > box.right + 0.5)
        out.push(`${child.tagName.toLowerCase()}.${child.className} ${Math.round(r.left)}–${Math.round(r.right)}`);
    }
    return { card: `${Math.round(box.left)}–${Math.round(box.right)}`, out };
  });
  expect(spill.out, `inside ${card} (${spill.card})`).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
}

for (const scheme of ["dark", "light"] as const) {
  for (const [name, viewport] of [
    ["desktop", { width: 1440, height: 1000 }],
    ["phone", { width: 390, height: 900 }],
  ] as const) {
    test(`an AML report's contents fit their card (${name}, ${scheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize(viewport);
      await page.goto(fixture("aml"));
      const view = page.locator(".report-preview .statement-view");
      await expect(view).toBeVisible();
      await fits(page, ".report-preview");

      // A funding address is shortened, its role on a line of its own.
      const deposit = view.locator(".statement-entry", { hasText: "signed the deposit" });
      const address = deposit.locator(".statement-address code");
      await expect(address).toHaveText("0x04E7…C8C6");
      await expect(address).toHaveAttribute("title", "0x04E7aD617B2f7c3b94e8A1C5D3a0f12E9bfaC8C6");
      const role = deposit.locator(".statement-role", { hasText: "signed the deposit" });
      const [a, r] = [await address.boundingBox(), await role.boundingBox()];
      expect(r!.y).toBeGreaterThanOrEqual(a!.y + a!.height - 1);
      // An address inside a role is shortened too.
      await expect(view.locator(".statement-entry", { hasText: "through deposit address" })).toContainText(
        "through deposit address 0xA0b8…eB48",
      );

      // The date on one line, its time under it.
      const when = deposit.locator(".statement-when");
      await expect(when.locator(".statement-date")).toHaveText("2026-12-07");
      const date = await when.locator(".statement-date").boundingBox();
      expect(date!.height).toBeLessThan(24);

      // Balances are rows with logos, not a bulleted list.
      const balances = view.locator(".statement-balances");
      await expect(balances.locator(".statement-balance")).toHaveCount(3);
      expect(await balances.evaluate((e) => getComputedStyle(e).listStyleType)).toBe("none");
      const earning = balances.locator(".statement-balance", { hasText: "Earning" });
      await expect(earning.locator(".token-badge")).toBeVisible();
      // Six decimals at most, the * explained below.
      await expect(earning.locator(".statement-amount")).toHaveText("3,198.041354*");
      await expect(view.locator(".statement-footnote")).toContainText("Amounts marked *");

      // A payment's two amounts on two lines.
      const sent = view.locator(".statement-entry", { hasText: "Payment sent" });
      const amounts = sent.locator("[data-side='out'] .statement-amount");
      await expect(amounts).toHaveCount(2);
      const [first, second] = [await amounts.nth(0).boundingBox(), await amounts.nth(1).boundingBox()];
      expect(second!.y).toBeGreaterThan(first!.y + first!.height - 1);

      // The transaction as a chip: the explorer link and a copy.
      const chip = sent.locator(".activity-detail-links li");
      await expect(chip.locator("a")).toHaveAttribute("href", /etherscan\.io\/tx\/0x05/);
      await expect(chip.locator("button")).toBeVisible();
      await shot(page, "aml");
    });

    test(`/verify's report fits the page (${name}, ${scheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize(viewport);
      await page.goto(fixture("verify"));
      await expect(page.locator(".statement-view")).toBeVisible();
      await fits(page, ".statement-verifier");
      await expect(page.locator(".statement-screening .statement-address code").first()).toHaveText("0x04E7…C8C6");
      await shot(page, "verify");
    });
  }
}
