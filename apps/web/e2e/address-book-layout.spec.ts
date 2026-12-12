import { expect, test, type Page } from "./fixtures/test";

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/sandbox");
  await expect(page.locator(".app-shell")).toBeVisible();
  const made: { fresh: string; named: string } = await page.evaluate(
    async () => {
      const path = "/e2e/fixtures/address-book-layout.tsx";
      const fixture = await import(/* @vite-ignore */ path);
      return fixture.mountAddressBookLayout();
    },
  );
  await expect(
    page.getByRole("region", { name: "Address book" }),
  ).toBeVisible();
  return made;
}

const shots = process.env.SEAL_ADDRESS_BOOK_SHOTS;

for (const width of [1280, 390])
  test(`Add contact saves a new SEAL address by name at ${width}px; a wrong address says why, and a known one is renamed`, async ({
    page,
  }) => {
    const { fresh, named } = await open(page, width);
    const book = page.getByRole("region", { name: "Address book" });
    const rows = book.getByRole("listitem");
    await expect(rows).toHaveCount(4);
    await book.getByRole("button", { name: "Add contact" }).click();
    // The form opens in the panel, at the top of the list: no dialog.
    const form = book.getByRole("form", { name: "New contact" });
    await expect(form).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect((await form.boundingBox())!.y).toBeLessThan(
      (await rows.first().boundingBox())!.y,
    );
    await expect(book.getByRole("button", { name: "Add contact" })).toHaveCount(
      0,
    );
    const address = form.getByRole("textbox", { name: "SEAL address" });
    const name = form.getByRole("textbox", { name: "Name" });
    const save = form.getByRole("button", { name: "Save" });

    // A wallet address is not a SEAL address: the send card's message, and no save.
    await address.fill("0x" + "12".repeat(20));
    await name.fill("Wallet");
    await expect(form.getByRole("alert")).toHaveText(
      "Paste a SEAL address. It starts with SEAL_. A wallet address cannot receive a private transfer.",
    );
    await expect(address).toHaveAttribute("aria-invalid", "true");
    await save.click();
    await expect(form).toBeVisible();
    await expect(rows).toHaveCount(4);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(0);
    if (shots)
      await book.screenshot({ path: `${shots}/add-error-${width}.png` });

    // A SEAL address: saved, the form closes, and it is in the list by its name.
    await address.fill(fresh);
    await expect(form.getByRole("alert")).toHaveCount(0);
    await name.fill("Alex");
    if (shots)
      await book.screenshot({ path: `${shots}/add-form-${width}.png` });
    await save.click();
    await expect(form).toHaveCount(0);
    await expect(rows).toHaveCount(5);
    await expect(
      book.getByRole("button", { name: "Edit contact · Alex" }),
    ).toBeVisible();

    // An address already in the book: its contact is renamed, not added twice.
    await book.getByRole("button", { name: "Add contact" }).click();
    await form.getByRole("textbox", { name: "SEAL address" }).fill(named);
    await form.getByRole("textbox", { name: "Name" }).fill("Laptop");
    await form.getByRole("button", { name: "Save" }).click();
    await expect(form).toHaveCount(0);
    await expect(rows).toHaveCount(5);
    await expect(
      book.getByRole("button", { name: "Edit contact · Laptop" }),
    ).toBeVisible();
    await expect(
      book.getByRole("button", { name: "Edit contact · mbp13" }),
    ).toHaveCount(0);

    // Cancel closes it without saving.
    await book.getByRole("button", { name: "Add contact" }).click();
    await form.getByRole("textbox", { name: "SEAL address" }).fill(fresh);
    await form.getByRole("button", { name: "Cancel" }).click();
    await expect(form).toHaveCount(0);
    await expect(rows).toHaveCount(5);
    if (shots) await book.screenshot({ path: `${shots}/added-${width}.png` });
  });

test("the address book's actions line up in every row, and a name is edited on its own line", async ({
  page,
}) => {
  await open(page, 1280);
  const book = page.getByRole("region", { name: "Address book" });
  const rows = book.getByRole("listitem");
  await expect(rows).toHaveCount(4);
  // Copy address sits at the same place in every row, whatever the contact button says.
  const copyLefts = await rows
    .getByRole("button", { name: "Copy address" })
    .evaluateAll((buttons) =>
      buttons.map((b) => Math.round(b.getBoundingClientRect().left)),
    );
  expect(new Set(copyLefts).size).toBe(1);
  // The contact button names the action; the row already shows the name.
  await expect(
    book.getByRole("button", { name: "Edit contact · mbp13" }),
  ).toHaveText("Edit contact");
  // Editing: the form takes its own line under the address, full width, and Copy address stays put.
  const first = rows.first();
  const recipient = first.locator(".transfer-address-book-recipient");
  const recipientBefore = (await recipient.boundingBox())!;
  const copyBefore = (await first
    .getByRole("button", { name: "Copy address" })
    .boundingBox())!;
  await first.getByRole("button", { name: "Add address to contacts" }).click();
  const field = first.getByRole("textbox", { name: "Contact name" });
  await expect(field).toBeVisible();
  const copyAfter = (await first
    .getByRole("button", { name: "Copy address" })
    .boundingBox())!;
  const recipientAfter = (await recipient.boundingBox())!;
  // Relative to its own row (the page above may move): same place.
  expect(Math.abs(copyAfter.x - copyBefore.x)).toBeLessThanOrEqual(1);
  expect(
    Math.abs(
      copyAfter.y - recipientAfter.y - (copyBefore.y - recipientBefore.y),
    ),
  ).toBeLessThanOrEqual(1);
  const fieldBox = (await field.boundingBox())!;
  const rowBox = (await first.boundingBox())!;
  expect(fieldBox.y).toBeGreaterThan(copyAfter.y + copyAfter.height - 1);
  expect(fieldBox.width).toBeGreaterThan(rowBox.width * 0.4);
  await field.fill("Johnny");
  await first.getByRole("button", { name: "Save contact" }).click();
  await expect(first.getByRole("button", { name: /^Johnny/ })).toBeVisible();
});

test("a copy button keeps its width when it says Copied, so the status beside it never moves", async ({
  page,
}) => {
  await open(page, 1280);
  const row = page.getByLabel("Transfer row");
  const button = row.getByRole("button", { name: "Copy link" });
  const status = row.getByTestId("status");
  const before = {
    button: (await button.boundingBox())!,
    status: (await status.boundingBox())!,
  };
  await button.click();
  await expect(row.getByRole("button", { name: "Copied" })).toBeVisible();
  const after = {
    button: (await row.getByRole("button", { name: "Copied" }).boundingBox())!,
    status: (await status.boundingBox())!,
  };
  expect(after.button.width).toBeCloseTo(before.button.width, 0);
  expect(after.status.x).toBeCloseTo(before.status.x, 0);
});

test("on a phone the address book stacks each address over its two actions, with no sideways scroll", async ({
  page,
}) => {
  await open(page, 390);
  const rows = page
    .getByRole("region", { name: "Address book" })
    .getByRole("listitem");
  await expect(rows).toHaveCount(4);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  const first = rows.first();
  const recipient = (await first
    .locator(".transfer-address-book-recipient")
    .boundingBox())!;
  const copy = (await first
    .getByRole("button", { name: "Copy address" })
    .boundingBox())!;
  expect(copy.y).toBeGreaterThanOrEqual(recipient.y + recipient.height - 1);
});
