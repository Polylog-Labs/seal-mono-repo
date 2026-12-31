import { expect, type Page } from "@playwright/test";

export const ticket = (page: Page) =>
  page.getByRole("region", { name: "Swap assets" });

/** The Swap page, selling `sell` for `buy`, in `mode` ("Swap", "Limit" or "Private quotes"). */
export async function openSwap(
  page: Page,
  mode: "Swap" | "Limit" | "Private quotes",
  sell: string,
  buy: string,
) {
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("button", { name: "Swap", exact: true })
    .click();
  const swap = ticket(page);
  await swap
    .getByRole("group", { name: "Order type" })
    .getByRole("button", { name: mode })
    .click();
  for (const [label, symbol] of [
    ["Swap from", sell],
    ["Swap to", buy],
  ] as const) {
    const select = swap.getByRole("button", { name: label });
    if ((await select.innerText()).trim() !== symbol) {
      await select.click();
      if (symbol === "WETH")
        await page.getByRole("textbox", { name: "Search assets" }).fill(symbol);
      await page
        .getByRole("option", { name: new RegExp(`^${symbol}\\b`) })
        .first()
        .click();
    }
    await expect(select).toHaveText(symbol);
  }
  return swap;
}

/** The relayer's public intent book: every order it holds open, by id. */
export async function openIntents(relayerUrl: string) {
  const book = await (await fetch(`${relayerUrl}/relay/intents`)).json();
  return book.intents as { id: string; expiresAt: string }[];
}
